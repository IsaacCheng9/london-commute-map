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
const EXTENT = 8192;
/** Room for the outline round an area, which is under 2 pixels each side. */
const OUTLINE = 32;
/** Match the options MapLibre uses for GeoJSON, so the shapes look the same. */
const TILE_OPTIONS = { extent: EXTENT, tolerance: 6, maxZoom: 18, clip: true };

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

  private ring(id: number): [number, number][] {
    const ring: [number, number][] = [];
    const start = id * RING_LENGTH;
    for (let i = start; i < start + RING_LENGTH; i += 2) {
      ring.push([this.corners[i]!, this.corners[i + 1]!]);
    }
    return ring;
  }
}
