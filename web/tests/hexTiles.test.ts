import { VectorTile } from "@mapbox/vector-tile";
import { GeoJSONVT } from "@maplibre/geojson-vt";
import { cellToBoundary, gridDisk, latLngToCell } from "h3-js";
import Pbf from "pbf";
import { describe, expect, it } from "vitest";
import { HEX_TILE_LAYER, HexTiles, RING_LENGTH } from "../src/map/hexTiles";

type Point = { x: number; y: number };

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

/** Read a tile as MapLibre does. */
const read = (data: Uint8Array) => {
  const layer = new VectorTile(new Pbf(data)).layers[HEX_TILE_LAYER];
  return Array.from({ length: layer?.length ?? 0 }, (_, i) => {
    const feature = layer!.feature(i);
    return {
      id: feature.id!,
      h3Index: feature.properties.h3Index,
      ring: feature.loadGeometry()[0]!,
    };
  });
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
  // Half the width of the outline round the chosen area, at its widest.
  const line = 23;
  return (
    Math.min(...xs) <= 8192 + line &&
    Math.max(...xs) >= -line &&
    Math.min(...ys) <= 8192 + line &&
    Math.max(...ys) >= -line
  );
};

describe("HexTiles", () => {
  // Four tiles meet here at every zoom from 10.
  const [lng, lat] = [0, 51.618016];
  const areas = gridDisk(latLngToCell(lat, lng, 9), 40).sort();
  const tiles = tilesOf(areas);
  const mapLibre = new GeoJSONVT(
    {
      type: "FeatureCollection",
      features: areas.map((area, id) => ({
        type: "Feature",
        id,
        properties: { h3Index: area },
        geometry: {
          type: "Polygon",
          coordinates: [cellToBoundary(area, true)],
        },
      })),
    },
    // MapLibre's own options for a GeoJSON source.
    { extent: 8192, buffer: 2048, tolerance: 6, maxZoom: 18 },
  );

  it.each([7, 8, 9, 10, 11, 12, 13, 14, 15])(
    "shows areas just as MapLibre would at zoom %i, also across tiles",
    (z) => {
      const x = 2 ** (z - 1);
      const y = Math.floor((340 / 1024) * 2 ** z);
      for (const [tileX, tileY] of [
        [x - 1, y - 1],
        [x, y - 1],
        [x - 1, y],
        [x, y],
      ] as const) {
        const before = (mapLibre.getTile(z, tileX, tileY)?.features ?? [])
          .map(({ id, geometry }) => ({
            id: id as number,
            ring: (geometry as unknown as [number, number][][])[0]!.map(
              ([px, py]) => ({ x: px, y: py }),
            ),
          }))
          .filter(({ ring }) => inSight(ring));
        const now = read(tiles.make(z, tileX, tileY)).filter(({ ring }) =>
          inSight(ring),
        );
        expect(now.map(({ id, ring }) => [id, shape(ring)])).toEqual(
          before.map(({ id, ring }) => [id, shape(ring)]),
        );
        for (const { id, h3Index } of now) expect(h3Index).toBe(areas[id]);
      }
      // Make sure that there was something to compare.
      expect(read(tiles.make(z, x, y)).length).toBeGreaterThan(5);
    },
  );

  it("holds few areas that are out of sight when zoomed out", () => {
    const all = read(tiles.make(10, 512, 340));
    const hidden = all.filter(({ ring }) => !inSight(ring));
    expect(hidden.length).toBeLessThan(all.length / 5);
  });

  it("keeps numbers and draws in the map data's order as areas are added", () => {
    const inOneTile = gridDisk(latLngToCell(51.5, 0.1, 9), 1).sort();
    const [a, b, c] = inOneTile as [string, string, string];
    const later = tilesOf([a, c]);
    later.add([b], corners([b]));
    const all = read(later.make(10, 512, 340));
    expect(all.map(({ id, h3Index }) => [h3Index, id])).toEqual([
      [a, 0],
      [b, 2],
      [c, 1],
    ]);
  });

  it("makes an empty tile where there are no areas", () => {
    expect(read(tiles.make(10, 0, 0))).toEqual([]);
    expect(read(new HexTiles().make(10, 512, 340))).toEqual([]);
  });
});
