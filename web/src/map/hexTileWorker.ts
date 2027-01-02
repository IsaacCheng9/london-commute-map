import { HexTiles } from "./hexTiles";

/**
 * Add areas to the map, update the outlined areas, or answer on the port that
 * came with a tile's place.
 */
export type HexTileRequest =
  | { readonly h3Indexes: string[]; readonly corners: Float64Array }
  | { readonly outlined: Uint32Array }
  | {
      readonly z: number;
      readonly x: number;
      readonly y: number;
      readonly fitLine?: boolean;
    };

const tiles = new HexTiles();

self.onmessage = ({ data, ports }: MessageEvent<HexTileRequest>) => {
  if ("corners" in data) {
    tiles.add(data.h3Indexes, data.corners);
  } else if ("outlined" in data) {
    tiles.setOutline(data.outlined);
  } else {
    const tile = data.fitLine
      ? tiles.makeOutline(data.z, data.x, data.y)
      : tiles.make(data.z, data.x, data.y);
    ports[0]!.postMessage(tile, [tile.buffer]);
  }
};
