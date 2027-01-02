import { WALK_SPEED_KMH } from "./directWalk";
import {
  LCMW_HEADER_BYTES,
  LCMW_MAX_WALK_MINS,
  type H3WalkSnapshot,
  type RemoteSnapshotBundle,
} from "./snapshotClient";
import type { WalkSpeed } from "./types";

/** Slower is the speed measured in the answers of TfL's journey planner. */
export const WALK_SPEEDS_KMH: Readonly<Record<WalkSpeed, number>> = {
  slower: 4.2,
  normal: WALK_SPEED_KMH,
  faster: 5.5,
};

/** Change a walk timed at the normal speed, to the nearest minute. */
export function scaleWalkMins(mins: number, speed: WalkSpeed): number {
  return Math.round(mins * (WALK_SPEED_KMH / WALK_SPEEDS_KMH[speed]));
}

/**
 * Retain only the LCMW header and `hex_h3_indices` prefix that
 * `scaleWalksBytes` needs, releasing the station and edge columns already
 * unpacked into `H3WalkSnapshot`.
 */
export function trimWalksBytes(
  walks: H3WalkSnapshot,
  walksBytes: Uint8Array,
): Uint8Array {
  if (!walksBytes) return walksBytes;
  const areasEnd = LCMW_HEADER_BYTES + 8 * walks.header.numHexes;
  return walksBytes.byteLength > areasEnd
    ? walksBytes.slice(0, areasEnd)
    : walksBytes;
}

function assembleWalksBytes(
  prefix: Uint8Array,
  areasEnd: number,
  numEdges: number,
  stationEdgeOffsets: Uint32Array,
  edgeHexIds: Uint16Array,
  edgeWalkMins: Uint8Array,
): Uint8Array {
  const columns = [stationEdgeOffsets, edgeHexIds, edgeWalkMins];
  const bytes = new Uint8Array(
    columns.reduce((size, { byteLength }) => size + byteLength, areasEnd),
  );
  bytes.set(prefix.subarray(0, areasEnd));
  new DataView(bytes.buffer).setUint32(16, numEdges, true);
  let at = areasEnd;
  for (const { buffer, byteOffset, byteLength } of columns) {
    bytes.set(new Uint8Array(buffer, byteOffset, byteLength), at);
    at += byteLength;
  }
  return bytes;
}

/**
 * Rewrite the walk file for another speed. Leave out any walks that become
 * longer than the engine accepts, which is also the longest anyone can choose.
 */
export function scaleWalksBytes(
  { walks, walksBytes }: Pick<RemoteSnapshotBundle, "walks" | "walksBytes">,
  speed: WalkSpeed,
): Uint8Array {
  const areasEnd = LCMW_HEADER_BYTES + 8 * walks.header.numHexes;
  if (speed === "normal") {
    if (!walksBytes) return walksBytes;
    const fullLength =
      areasEnd +
      walks.stationEdgeOffsets.byteLength +
      walks.edgeHexIds.byteLength +
      walks.edgeWalkMins.byteLength;
    if (
      walksBytes.byteLength === fullLength ||
      walksBytes.byteLength < areasEnd
    ) {
      return walksBytes;
    }
    return assembleWalksBytes(
      walksBytes,
      areasEnd,
      walks.header.numEdges,
      walks.stationEdgeOffsets,
      walks.edgeHexIds,
      walks.edgeWalkMins,
    );
  }
  const hexIds: number[] = [];
  const mins: number[] = [];
  const stationEdgeOffsets = walks.stationEdgeOffsets.map((end, station) => {
    const start = station === 0 ? end : walks.stationEdgeOffsets[station - 1]!;
    for (let i = start; i < end; i++) {
      const walk = scaleWalkMins(walks.edgeWalkMins[i]!, speed);
      if (walk > LCMW_MAX_WALK_MINS) continue;
      hexIds.push(walks.edgeHexIds[i]!);
      mins.push(walk);
    }
    return mins.length;
  });
  const edgeHexIds = Uint16Array.from(hexIds);
  const edgeWalkMins = Uint8Array.from(mins);

  // Keep the header and areas, and replace the columns after them.
  return assembleWalksBytes(
    walksBytes,
    areasEnd,
    mins.length,
    stationEdgeOffsets,
    edgeHexIds,
    edgeWalkMins,
  );
}
