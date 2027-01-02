import { VectorTile } from "@mapbox/vector-tile";
import {
  cellToBoundary,
  directedEdgeToBoundary,
  getDirectedEdgeDestination,
  gridDisk,
  latLngToCell,
  originToDirectedEdges,
} from "h3-js";
import Pbf from "pbf";
import { describe, expect, it } from "vitest";
import {
  FIT_LINE_TILE_LAYER,
  HEX_TILE_LAYER,
  HexTiles,
  projectMercatorX,
  projectMercatorY,
  RING_LENGTH,
} from "../src/map/hexTiles";

type Point = { x: number; y: number };

const EXTENT = 8192;

const corners = (areas: readonly string[]): Float64Array => {
  const all = areas.flatMap((area) => cellToBoundary(area, true).flat());
  expect(all).toHaveLength(areas.length * RING_LENGTH);
  return new Float64Array(all);
};

const tilesOf = (areas: readonly string[]): HexTiles => {
  const tiles = new HexTiles();
  tiles.add(areas, corners(areas));
  return tiles;
};

/** Read a hex polygon tile as MapLibre does. */
const readHexes = (data: Uint8Array) => {
  const tile = new VectorTile(new Pbf(data));
  const layer = tile.layers[HEX_TILE_LAYER];
  return {
    layer,
    features: Array.from({ length: layer?.length ?? 0 }, (_, i) => {
      const feature = layer!.feature(i);
      return {
        id: feature.id!,
        type: feature.type,
        properties: feature.properties,
        ring: feature.loadGeometry()[0]!,
      };
    }),
  };
};

/** Read a fit-line tile as MapLibre does. */
const readFitLine = (data: Uint8Array) => {
  const tile = new VectorTile(new Pbf(data));
  const layer = tile.layers[FIT_LINE_TILE_LAYER];
  const lines: Point[][] = [];
  for (let i = 0; i < (layer?.length ?? 0); i++) {
    const feature = layer!.feature(i);
    expect(feature.type).toBe(2);
    expect(Object.keys(feature.properties)).toEqual([]);
    lines.push(...feature.loadGeometry());
  }
  return { layer, lines };
};

/** Compute signed area in tile space (positive = CW in y-down coordinates). */
const signedArea = (ring: readonly Point[]): number => {
  let sum = 0;
  for (let i = 0, len = ring.length, j = len - 1; i < len; j = i++) {
    const p1 = ring[i]!;
    const p2 = ring[j]!;
    sum += (p2.x - p1.x) * (p1.y + p2.y);
  }
  return sum;
};

/** Project an H3 cell directly into integer tile coordinates for comparison. */
const expectedRing = (area: string, z: number, tx: number, ty: number): Point[] => {
  const z2 = 2 ** z;
  const pts = cellToBoundary(area, true)
    .slice(0, 6)
    .map(([lng, lat]) => ({
      x: Math.round(EXTENT * (projectMercatorX(lng!) * z2 - tx)),
      y: Math.round(EXTENT * (projectMercatorY(lat!) * z2 - ty)),
    }));
  if (signedArea(pts) < 0) pts.reverse();
  pts.push({ ...pts[0]! });
  return pts;
};

/** Write a closed ring from its least corner, as any may come first. */
const shape = (ring: readonly Point[]): string => {
  const points = ring.slice(0, -1).map(({ x, y }) => `${x},${y}`);
  const first = points.indexOf([...points].sort()[0]!);
  return [...points.slice(first), ...points.slice(0, first)].join(" ");
};

/** Say if a shape shows in its tile, whose own size is 8192. */
const inSight = (ring: readonly Point[]): boolean => {
  const xs = ring.map(({ x }) => x);
  const ys = ring.map(({ y }) => y);
  const line = 23;
  return (
    Math.min(...xs) <= EXTENT + line &&
    Math.max(...xs) >= -line &&
    Math.min(...ys) <= EXTENT + line &&
    Math.max(...ys) >= -line
  );
};

describe("HexTiles", () => {
  // Four tiles meet here at every zoom from 10.
  const [lng, lat] = [0, 51.618016];
  const areas = gridDisk(latLngToCell(lat, lng, 9), 40).sort();
  const tiles = tilesOf(areas);

  it.each([7, 8, 9, 10, 11, 12, 13, 14, 15])(
    "encodes exact MVT v2 polygons with CW winding and integer IDs at zoom %i across tiles",
    (z) => {
      const x = 2 ** (z - 1);
      const y = Math.floor((340 / 1024) * 2 ** z);
      let checked = 0;
      for (const [tileX, tileY] of [
        [x - 1, y - 1],
        [x, y - 1],
        [x - 1, y],
        [x, y],
      ] as const) {
        const raw = tiles.make(z, tileX, tileY);
        expect(raw.buffer.byteLength).toBe(raw.byteLength);
        const { layer, features } = readHexes(raw);
        if (!layer) continue;
        expect(layer.version).toBe(2);
        expect(layer.extent).toBe(EXTENT);

        for (const feature of features) {
          expect(feature.type).toBe(3);
          // No h3Index string properties are encoded; lookup uses integer feature.id.
          expect(Object.keys(feature.properties)).toEqual([]);
          expect(feature.id).toBeGreaterThanOrEqual(0);
          expect(feature.id).toBeLessThan(areas.length);
          // Every polygon exterior ring must be closed with positive MVT v2 area.
          expect(feature.ring[0]).toEqual(feature.ring.at(-1));
          expect(signedArea(feature.ring)).toBeGreaterThan(0);

          const expected = expectedRing(areas[feature.id]!, z, tileX, tileY);
          const fullyInsideTile = expected.every(
            ({ x: px, y: py }) => px >= 0 && px <= EXTENT && py >= 0 && py <= EXTENT,
          );
          if (fullyInsideTile) {
            expect(shape(feature.ring)).toBe(shape(expected));
            checked++;
          } else {
            // Clipped polygons stay within the quarter-tile buffer bounds.
            for (const pt of feature.ring) {
              expect(pt.x).toBeGreaterThanOrEqual(-EXTENT / 4 - 1);
              expect(pt.x).toBeLessThanOrEqual(EXTENT + EXTENT / 4 + 1);
              expect(pt.y).toBeGreaterThanOrEqual(-EXTENT / 4 - 1);
              expect(pt.y).toBeLessThanOrEqual(EXTENT + EXTENT / 4 + 1);
            }
          }
        }
      }
      expect(checked).toBeGreaterThan(0);
      expect(readHexes(tiles.make(z, x, y)).features.length).toBeGreaterThan(5);
    },
  );

  it("clips oversized polygons at high zoom cleanly with zero seams at the tile edge", () => {
    const z = 15;
    const x = 2 ** (z - 1);
    const y = Math.floor((340 / 1024) * 2 ** z);
    const left = readHexes(tiles.make(z, x - 1, y)).features;
    const right = readHexes(tiles.make(z, x, y)).features;
    const rightById = new Map(right.map((f) => [f.id, f.ring]));

    let sharedCount = 0;
    for (const f of left) {
      const twin = rightById.get(f.id);
      if (!twin) continue;
      sharedCount++;
      // Every vertex inside the shared buffer zone matches shifted left coords.
      const leftSet = new Set(
        f.ring.map(({ x: px, y: py }) => `${px - EXTENT},${py}`),
      );
      for (const pt of twin) {
        if (pt.x >= 0 && pt.x < EXTENT / 4 && pt.y >= 0 && pt.y <= EXTENT) {
          expect(leftSet.has(`${pt.x},${pt.y}`)).toBe(true);
        }
      }
    }
    expect(sharedCount).toBeGreaterThan(0);
  });

  it("holds few areas that are out of sight when zoomed out", () => {
    const all = readHexes(tiles.make(10, 512, 340)).features;
    const hidden = all.filter(({ ring }) => !inSight(ring));
    expect(hidden.length).toBeLessThan(all.length / 5);
  });

  it("keeps numbers and draws in the map data's order as areas are added", () => {
    const inOneTile = gridDisk(latLngToCell(51.5, 0.1, 9), 1).sort();
    const [a, b, c] = inOneTile as [string, string, string];
    const later = tilesOf([a, c]);
    later.add([b], corners([b]));
    const all = readHexes(later.make(10, 512, 340)).features;
    expect(all.map(({ id }) => id)).toEqual([0, 2, 1]);
  });

  it("makes distinct empty tiles where there are no areas", () => {
    const emptyA = tiles.make(10, 0, 0);
    const emptyB = new HexTiles().make(10, 512, 340);
    expect(emptyA.byteLength).toBe(0);
    expect(emptyB.byteLength).toBe(0);
    // Distinct buffers ensure transferring one never detaches another.
    expect(emptyA.buffer).not.toBe(emptyB.buffer);
    expect(readHexes(emptyA).features).toEqual([]);
    expect(readHexes(emptyB).features).toEqual([]);
  });

  describe("fit-line vector tiles", () => {
    const small = gridDisk(latLngToCell(51.5, -0.1, 9), 5).sort();
    const smallTiles = tilesOf(small);
    const idByH3 = new Map(small.map((h3, i) => [h3, i]));
    const tileZ = 10;
    const tileX = Math.floor(projectMercatorX(-0.1) * 2 ** tileZ);
    const tileY = Math.floor(projectMercatorY(51.5) * 2 ** tileZ);

    const expectedEdgesInTile = (fitting: readonly string[]) => {
      const z2 = 2 ** tileZ;
      return fitting
        .flatMap(originToDirectedEdges)
        .filter((edge) => !fitting.includes(getDirectedEdgeDestination(edge)))
        .map((edge) => {
          const [[lng0, lat0], [lng1, lat1]] = directedEdgeToBoundary(edge, true) as [
            [number, number],
            [number, number],
          ];
          const x0 = Math.round(EXTENT * (projectMercatorX(lng0) * z2 - tileX));
          const y0 = Math.round(EXTENT * (projectMercatorY(lat0) * z2 - tileY));
          const x1 = Math.round(EXTENT * (projectMercatorX(lng1) * z2 - tileX));
          const y1 = Math.round(EXTENT * (projectMercatorY(lat1) * z2 - tileY));
          return [
            `${Math.min(x0, x1)},${Math.min(y0, y1)}`,
            `${Math.max(x0, x1)},${Math.max(y0, y1)}`,
          ].join(":");
        })
        .sort();
    };

    const actualEdgesInTile = (lines: readonly Point[][]) => {
      const edges: string[] = [];
      for (const line of lines) {
        for (let i = 1; i < line.length; i++) {
          const a = line[i - 1]!;
          const b = line[i]!;
          edges.push(
            [
              `${Math.min(a.x, b.x)},${Math.min(a.y, b.y)}`,
              `${Math.max(a.x, b.x)},${Math.max(a.y, b.y)}`,
            ].join(":"),
          );
        }
      }
      return edges.sort();
    };

    it("stitches boundary edges into closed polylines including holes", () => {
      const center = latLngToCell(51.5, -0.1, 9);
      const ring = gridDisk(center, 2).filter((h3) => h3 !== center);
      smallTiles.setOutline(Uint32Array.from(ring, (h3) => idByH3.get(h3)!));

      const raw = smallTiles.makeOutline(tileZ, tileX, tileY);
      const { layer, lines } = readFitLine(raw);
      expect(layer?.version).toBe(2);
      expect(layer?.extent).toBe(EXTENT);
      // Outer boundary loop + inner hole loop = 2 continuous stitched loops.
      expect(lines.length).toBe(2);
      for (const loop of lines) {
        expect(loop[0]).toEqual(loop.at(-1));
      }
      expect(actualEdgesInTile(lines)).toEqual(expectedEdgesInTile(ring));
    });

    it("clips fit-line polylines cleanly across tile boundaries", () => {
      const idByArea = new Map(areas.map((h3, i) => [h3, i]));
      // Radius 10 (~3 km) sits right across the 4-tile meeting point at zoom 12.
      const inner = gridDisk(latLngToCell(lat, lng, 9), 10);
      const boundaryIds = Uint32Array.from(inner, (h3) => idByArea.get(h3)!);
      tiles.setOutline(boundaryIds);
      const z = 12;
      const x = 2 ** (z - 1);
      const y = Math.floor((340 / 1024) * 2 ** z);
      let totalSegments = 0;
      for (const [tileX, tileY] of [
        [x - 1, y - 1],
        [x, y - 1],
        [x - 1, y],
        [x, y],
      ] as const) {
        const { lines } = readFitLine(tiles.makeOutline(z, tileX, tileY));
        for (const line of lines) {
          expect(line.length).toBeGreaterThanOrEqual(2);
          totalSegments += line.length - 1;
          for (const pt of line) {
            expect(pt.x).toBeGreaterThanOrEqual(-65);
            expect(pt.x).toBeLessThanOrEqual(EXTENT + 65);
            expect(pt.y).toBeGreaterThanOrEqual(-65);
            expect(pt.y).toBeLessThanOrEqual(EXTENT + 65);
          }
        }
      }
      expect(totalSegments).toBeGreaterThan(20);
      tiles.setOutline(new Uint32Array(0));
    });

    it("returns empty tiles before any outline is set and after clearing", () => {
      const fresh = tilesOf(small);
      expect(fresh.makeOutline(tileZ, tileX, tileY).byteLength).toBe(0);

      fresh.setOutline(Uint32Array.of(0));
      expect(readFitLine(fresh.makeOutline(tileZ, tileX, tileY)).lines).toHaveLength(1);

      fresh.setOutline(new Uint32Array(0));
      const cleared = fresh.makeOutline(tileZ, tileX, tileY);
      expect(cleared.byteLength).toBe(0);
      expect(readFitLine(cleared).lines).toEqual([]);
    });
  });
});
