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
    ports[0]!.postMessage(tiles.make(data.z, data.x, data.y));
  }
};
