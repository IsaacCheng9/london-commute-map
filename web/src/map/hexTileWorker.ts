import { HexTiles } from "./hexTiles";

/** Add areas to the map, or answer on the port that came with a tile's place. */
export type HexTileRequest =
  | { readonly h3Indexes: string[]; readonly corners: Float64Array }
  | { readonly z: number; readonly x: number; readonly y: number };

const tiles = new HexTiles();

self.onmessage = ({ data, ports }: MessageEvent<HexTileRequest>) => {
  if ("corners" in data) {
    tiles.add(data.h3Indexes, data.corners);
  } else {
    // Copy the tile out, as sending it whole would send its spare room too.
    const tile = tiles.make(data.z, data.x, data.y).slice();
    ports[0]!.postMessage(tile, [tile.buffer]);
  }
};
