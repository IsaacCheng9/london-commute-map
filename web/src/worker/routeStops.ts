import { LCMT_HEADER_BYTES, parseTimetableHeader } from "./snapshotClient";

/** Stop IDs of every rail route pattern in a timetable, by route name. */
export type RouteStops = ReadonlyMap<string, readonly Uint16Array[]>;

const BUS_MODE_CODE = 5;

/**
 * Read the ordered stops of each rail route from an LCMT timetable that the
 * engine has already validated.
 */
export function readRouteStops(bytes: Uint8Array): RouteStops {
  const header = parseTimetableHeader(bytes);
  const { numStops, numRoutes, numTrips, numRouteStops } = header;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const u32 = (start: number, index: number) =>
    view.getUint32(start + 4 * index, true);

  // Walk the column layout documented in engine/README.md.
  const stopOffsets =
    LCMT_HEADER_BYTES + 4 * (numStops + 1) + 2 * header.numStopRoutes;
  const modes = stopOffsets + 8 * (numRoutes + 1);
  const routeStops = modes + 3 * numRoutes;
  const stopNameOffsets =
    routeStops +
    2 * numRouteStops +
    4 * (numTrips + 1) +
    3 * numTrips +
    4 * header.numStopTimes +
    4 * (numStops + 1) +
    3 * header.numTransfers;
  const nameOffsets =
    stopNameOffsets + 4 * (numStops + 1) + u32(stopNameOffsets, numStops);
  const names = nameOffsets + 4 * (numRoutes + 1);

  const routes = new Map<string, Uint16Array[]>();
  for (let route = 0; route < numRoutes; route += 1) {
    if (view.getUint8(modes + route) === BUS_MODE_CODE) continue;
    const name = decoder.decode(
      bytes.subarray(
        names + u32(nameOffsets, route),
        names + u32(nameOffsets, route + 1),
      ),
    );
    const first = u32(stopOffsets, route);
    const stops = Uint16Array.from(
      { length: u32(stopOffsets, route + 1) - first },
      (_, index) => view.getUint16(routeStops + 2 * (first + index), true),
    );
    routes.set(name, [...(routes.get(name) ?? []), stops]);
  }
  return routes;
}

/**
 * Return the stops between two stops on a named route, using the pattern with
 * the fewest, or undefined when no pattern runs from one to the other.
 */
export function findViaStops(
  routes: RouteStops,
  routeName: string,
  fromStop: number,
  toStop: number,
): readonly number[] | undefined {
  let best: readonly number[] | undefined;
  for (const stops of routes.get(routeName) ?? []) {
    let from = -1;
    for (let index = 0; index < stops.length; index += 1) {
      // Restart at the latest boarding stop because a loop can call twice.
      if (stops[index] === fromStop) from = index;
      else if (stops[index] === toStop && from >= 0) {
        if (!best || index - from - 1 < best.length) {
          best = [...stops.subarray(from + 1, index)];
        }
        from = -1;
      }
    }
  }
  return best;
}
