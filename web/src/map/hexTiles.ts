import { geoJSONToTile } from "@maplibre/geojson-vt";
import { fromGeojsonVt } from "@maplibre/vt-pbf";

export const HEX_TILES_PROTOCOL = "hexes";
export const HEX_TILES_URL = `${HEX_TILES_PROTOCOL}://{z}/{x}/{y}`;
/** The name MapLibre knows the areas by inside each tile. */
export const HEX_TILE_LAYER = "hexes";

/** Numbers for each area: six corners as [lng, lat], and the first again. */
export const RING_LENGTH = 14;
/** Almost twice as wide as any area, in degrees. */
const AREA_DEGREES = 0.01;
/** Degrees to round to, as the middles of two sides are 0.001 or more apart. */
const SIDE_DEGREES = 1e-4;
const EXTENT = 8192;
/** Room for the outline round an area, which is under 2 pixels each side. */
const OUTLINE = 32;
/** Match the options MapLibre uses for GeoJSON, so the shapes look the same. */
const TILE_OPTIONS = { extent: EXTENT, tolerance: 6, maxZoom: 18, clip: true };

type Point = [lng: number, lat: number];

const lngAt = (x: number): number => (x - 0.5) * 360;
const latAt = (y: number): number =>
  (Math.atan(Math.sinh((1 - 2 * y) * Math.PI)) * 180) / Math.PI;

/**
 * Make map tiles of the areas, each when it is asked for.
 *
 * MapLibre would otherwise keep a copy of every area at every zoom.
 */
export class HexTiles {
  /** Each area's place in this list is its number on the map. */
  private h3Indexes: string[] = [];
  private corners = new Float64Array();
  private order: number[] = [];

  /** Add areas after those already here, with `RING_LENGTH` numbers each. */
  add(h3Indexes: readonly string[], corners: Float64Array): void {
    const before = this.corners;
    this.corners = new Float64Array(before.length + corners.length);
    this.corners.set(before);
    this.corners.set(corners, before.length);
    this.h3Indexes = [...this.h3Indexes, ...h3Indexes];
    // Outlines overlap, so draw in the order of the map data, which is sorted.
    this.order = [...this.h3Indexes.keys()].sort((a, b) =>
      this.h3Indexes[a]! < this.h3Indexes[b]! ? -1 : 1,
    );
  }

  /** Make one tile in the Mapbox Vector Tile format. */
  make(z: number, x: number, y: number): Uint8Array {
    const size = 1 / 2 ** z;
    // Reach past each edge by an area and its outline, so that nothing in sight
    // is cut short. MapLibre reaches a quarter of a tile, which when zoomed out
    // would hold and colour twice as many areas. Match it when zoomed in.
    const area = (AREA_DEGREES / 360 / size) * EXTENT;
    const buffer = Math.min(area + OUTLINE, EXTENT / 4);
    const reach = buffer / EXTENT;
    const west = lngAt((x - reach) * size) - AREA_DEGREES;
    const east = lngAt((x + 1 + reach) * size) + AREA_DEGREES;
    const north = latAt((y - reach) * size) + AREA_DEGREES;
    const south = latAt((y + 1 + reach) * size) - AREA_DEGREES;
    // Leave out most areas by one corner, as cutting them all is slow.
    const near = this.order.filter((id) => {
      const lng = this.corners[id * RING_LENGTH]!;
      const lat = this.corners[id * RING_LENGTH + 1]!;
      return lng > west && lng < east && lat > south && lat < north;
    });
    const tile = geoJSONToTile(
      {
        type: "FeatureCollection",
        features: near.map((id) => ({
          type: "Feature",
          id,
          properties: { h3Index: this.h3Indexes[id] },
          geometry: { type: "Polygon", coordinates: [this.ring(id)] },
        })),
      },
      z,
      x,
      y,
      { ...TILE_OPTIONS, buffer },
    );
    const layers = { [HEX_TILE_LAYER]: tile };
    return fromGeojsonVt(layers, { version: 2, extent: EXTENT });
  }

  /** Return the sides that only one of these areas has, which go round them. */
  outline(ids: readonly number[]): Point[][] {
    const sides = new Map<number, Point[]>();
    for (const id of ids) {
      const ring = this.ring(id);
      for (let i = 1; i < ring.length; i++) {
        const side = ring.slice(i - 1, i + 1) as [Point, Point];
        // Know a side by its middle, which is the same from both areas.
        const [lng, lat] = ([0, 1] as const).map((n) =>
          Math.round((side[0][n] + side[1][n]) / 2 / SIDE_DEGREES),
        );
        const middle = lng! * 1e7 + lat!;
        if (!sides.delete(middle)) sides.set(middle, side);
      }
    }
    return [...sides.values()];
  }

  private ring(id: number): Point[] {
    const ring: Point[] = [];
    const start = id * RING_LENGTH;
    for (let i = start; i < start + RING_LENGTH; i += 2) {
      ring.push([this.corners[i]!, this.corners[i + 1]!]);
    }
    return ring;
  }
}
