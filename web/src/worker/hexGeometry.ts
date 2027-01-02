import { cellToBoundary, cellToLatLng } from "h3-js";
import {
  HEX_CORNER_STRIDE,
  HEX_VERTICES,
  type HexGeometryBatch,
} from "../shared/h3";

export interface BuildHexGeometryOptions {
  /** Omit h3Indexes when the batch aligns 1:1 with IsochroneResponse.cells. */
  readonly omitIndexes?: boolean;
  /** Mark h3Indexes as strictly ascending lexicographically. */
  readonly sorted?: boolean;
  /** Precomputed [lat, lng] array matching `h3Indexes` 1:1, to avoid cellToLatLng. */
  readonly precomputedCenters?: Float64Array;
  /** Optional fallback centre lookup for partial batches. */
  readonly getCenter?: (h3Index: string) => readonly [number, number] | undefined;
}

/**
 * Compute packed centres and 6-vertex [lng, lat] boundary rings for a list of
 * H3 cells inside the router worker.
 */
export function buildHexGeometryBatch(
  h3Indexes: readonly string[],
  options: BuildHexGeometryOptions = {},
): HexGeometryBatch {
  const count = h3Indexes.length;
  const centers = new Float64Array(count * 2);
  const corners = new Float64Array(count * HEX_CORNER_STRIDE);

  if (options.precomputedCenters && options.precomputedCenters.length === count * 2) {
    centers.set(options.precomputedCenters);
  } else {
    const getCenter = options.getCenter;
    for (let i = 0; i < count; i++) {
      const h3Index = h3Indexes[i]!;
      const center = getCenter?.(h3Index) ?? cellToLatLng(h3Index);
      centers[i * 2] = center[0];
      centers[i * 2 + 1] = center[1];
    }
  }

  for (let i = 0; i < count; i++) {
    const ring = cellToBoundary(h3Indexes[i]!, true);
    const off = i * HEX_CORNER_STRIDE;
    const ringLen = ring.length;
    for (let v = 0; v < HEX_VERTICES; v++) {
      // Repeat the last vertex for pentagons so every slot holds 6 pairs.
      const pt = ring[v < ringLen ? v : ringLen - 1]!;
      corners[off + v * 2] = pt[0];
      corners[off + v * 2 + 1] = pt[1];
    }
  }

  return {
    ...(options.omitIndexes ? {} : { h3Indexes: [...h3Indexes] }),
    ...(options.sorted ? { sorted: true } : {}),
    centers,
    corners,
  };
}
