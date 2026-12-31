import { WALK_SPEED_KMH } from "./directWalk";
import {
  LCMW_HEADER_BYTES,
  LCMW_MAX_WALK_MINS,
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
 * Rewrite the station walks for another speed. Leave out any that become
 * longer than the engine accepts, which is also the longest walk anyone can
 * choose.
 */
export function withWalkSpeed(
  snapshots: RemoteSnapshotBundle,
  speed: WalkSpeed,
): RemoteSnapshotBundle {
  if (speed === "normal") return snapshots;
  const { walks, walksBytes } = snapshots;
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
  const areasEnd = LCMW_HEADER_BYTES + 8 * walks.header.numHexes;
  const columns = [stationEdgeOffsets, edgeHexIds, edgeWalkMins];
  const bytes = new Uint8Array(
    columns.reduce((size, { byteLength }) => size + byteLength, areasEnd),
  );
  bytes.set(walksBytes.subarray(0, areasEnd));
  new DataView(bytes.buffer).setUint32(16, mins.length, true);
  let at = areasEnd;
  for (const { buffer, byteLength } of columns) {
    bytes.set(new Uint8Array(buffer), at);
    at += byteLength;
  }
  return {
    ...snapshots,
    walksBytes: bytes,
    walks: {
      ...walks,
      header: { ...walks.header, numEdges: mins.length },
      stationEdgeOffsets,
      edgeHexIds,
      edgeWalkMins,
    },
  };
}
