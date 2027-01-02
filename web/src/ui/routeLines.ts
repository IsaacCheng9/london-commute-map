/** Extract compact, deduplicated transit-line dots from area routes. */
import { nameService } from "../worker/services";
import type {
  AreaRouteLines,
  AreaRoutes,
  AreaTravel,
  RouteLeg,
  RouteLine,
  TransitMode,
} from "../worker/types";
import { getModeTagClass } from "./modeTag";

const MODE_DOT_LABELS: Readonly<
  Record<Exclude<TransitMode, "tube" | "national_rail" | "overground">, string>
> = {
  elizabeth: "Elizabeth line",
  dlr: "DLR",
  bus: "Bus",
  tram: "Tram",
  river_bus: "River Bus",
};

/** Name a transit leg for a compact line tooltip. */
function labelRouteLine(mode: TransitMode, routeName: string): string {
  if (mode === "tube" || mode === "national_rail" || mode === "overground") {
    return nameService(routeName);
  }
  return MODE_DOT_LABELS[mode];
}

/** Return the ordered unique transit lines for a route's legs, skipping walks. */
export function extractRouteLines(
  legs: readonly RouteLeg[] | null | undefined,
): readonly RouteLine[] {
  if (!legs || legs.length === 0) return [];
  const seen = new Set<string>();
  const lines: RouteLine[] = [];
  for (const { mode, routeName } of legs) {
    if (!mode) continue;
    const className = getModeTagClass(mode, routeName);
    if (seen.has(className)) continue;
    seen.add(className);
    lines.push({ label: labelRouteLine(mode, routeName), className });
  }
  return lines;
}

/** Build a compact deduplicated table of transit lines across all areas. */
export function buildAreaRouteLines({
  routes,
  pinA,
  pinB,
}: Pick<AreaRoutes, "routes" | "pinA" | "pinB">): AreaRouteLines {
  const lines: (readonly RouteLine[])[] = [];
  const keyToId = new Map<string, number>();
  const routeToLineId = new Uint32Array(routes.length);

  for (let i = 0; i < routes.length; i += 1) {
    const extracted = extractRouteLines(routes[i]!.legs);
    const key = extracted.map(({ className }) => className).join("\0");
    let id = keyToId.get(key);
    if (id === undefined) {
      id = lines.length;
      keyToId.set(key, id);
      lines.push(extracted);
    }
    routeToLineId[i] = id;
  }

  const remap = (source: Uint32Array): Uint32Array =>
    Uint32Array.from(source, (routeId) => routeToLineId[routeId]!);

  return {
    lines,
    pinA: remap(pinA),
    pinB: pinB ? remap(pinB) : null,
  };
}

const hexIndexCache = new WeakMap<AreaTravel, ReadonlyMap<string, number>>();

function getHexIndexMap(areaTravel: AreaTravel): ReadonlyMap<string, number> {
  let map = hexIndexCache.get(areaTravel);
  if (!map) {
    const next = new Map<string, number>();
    const { h3Indexes } = areaTravel;
    for (let i = 0; i < h3Indexes.length; i += 1) {
      next.set(h3Indexes[i]!, i);
    }
    hexIndexCache.set(areaTravel, next);
    map = next;
  }
  return map;
}

/**
 * Look up the ordered unique transit lines for one hex from AreaTravel.
 * Returns undefined when route lines are unavailable or walk-only.
 */
export function getAreaRouteLines(
  areaTravel: AreaTravel | undefined,
  hexId: string,
): readonly RouteLine[] | undefined {
  const routeLines = areaTravel?.routeLines;
  if (!routeLines) return undefined;
  const idx = getHexIndexMap(areaTravel).get(hexId);
  if (idx === undefined) return undefined;
  const first = routeLines.lines[routeLines.pinA[idx]!] ?? [];
  if (!routeLines.pinB) {
    return first.length > 0 ? first : undefined;
  }
  const second = routeLines.lines[routeLines.pinB[idx]!] ?? [];
  if (first.length === 0) return second.length > 0 ? second : undefined;
  if (second.length === 0) return first;
  const seen = new Set(first.map(({ className }) => className));
  const combined = [...first];
  for (const line of second) {
    if (seen.has(line.className)) continue;
    seen.add(line.className);
    combined.push(line);
  }
  return combined;
}
