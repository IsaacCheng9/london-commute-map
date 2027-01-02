// Read journey times and trains from the map's data, for check_times.py,
// compare_builds.py and check_bad_days.py.
//
// Usage: node map_times.mjs <folder of map data> [folder of engine] < journeys.json
//
// Print { minutes, trains, lines, stops }: the scheduled minutes for each
// journey, or null for no route, each weekday departure, such as "Orpington
// 07:20", how many trains each line has, and the name of each stop. For a
// journey without an area, give the minutes from every area that has a route,
// or the bad-day time (P90) if it asks for random delays. For a journey from a
// station, give { leave, typical, bad, rides }: the minute its first train is
// due, the typical and bad-day minutes (P50 and P90) from then until its last
// train arrives, and the name of each train's route with the walk before it. Give
// null if it takes no train, or can't be made on a bad day.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [folder, engine = folder] = process.argv.slice(2).map(path => resolve(path));
const read = name => readFileSync(resolve(folder, name));
const { default: init, WasmRouter } = await import(pathToFileURL(resolve(engine, 'router_wasm.js')));
await init({ module_or_path: readFileSync(resolve(engine, 'router_wasm_bg.wasm')) });

function load(suffix) {
    const timetable = read(`timetable${suffix}.bin`);
    const walks = read(`h3_walks${suffix}.bin`);
    const router = WasmRouter.from_snapshots.length >= 4
        ? WasmRouter.from_snapshots(timetable, read('delays.bin'), walks, read('rents.bin'))
        : WasmRouter.from_snapshots(timetable, read('delays.bin'), walks);
    const areas = Array.from({ length: router.num_hexes() }, (_, i) => walks.readBigUInt64LE(20 + 8 * i));
    const stops = Array.from({ length: router.num_stops() }, (_, i) => router.stop_name(i));
    return { timetable, walks, router, areas, stops };
}

const networks = { false: load('') };
if (existsSync(resolve(folder, 'timetable_buses.bin'))) networks.true = load('_buses');

// Find the area with the shortest walk to a stop, as [minutes, area].
function nearestArea(walks, stop) {
    const [numAreas, numStops, numWalks] = [8, 12, 16].map(at => walks.readUInt32LE(at));
    const offsets = 20 + 8 * numAreas;
    const areas = offsets + 4 * (numStops + 1);
    let nearest = [Infinity, -1];
    for (let i = walks.readUInt32LE(offsets + 4 * stop); i < walks.readUInt32LE(offsets + 4 * stop + 4); i++) {
        const mins = walks[areas + 2 * numWalks + i];
        if (mins < nearest[0]) nearest = [mins, walks.readUInt16LE(areas + 2 * i)];
    }
    return nearest;
}

const minutes = JSON.parse(readFileSync(0, 'utf8')).map(({ area, from, work, time, buses, draws }) => {
    const { walks, router, areas, stops } = networks[buses] ?? { areas: [], stops: [] };
    const stop = stops.indexOf(work);
    const [hours, mins] = time.split(':').map(Number);
    // Arrive by a morning time (0) or leave at an evening one (1), using that
    // part of the timetable (1 or 4). As on the map, walk up to 30 minutes.
    const [direction, trips] = hours < 12 ? [0, 1] : [1, 4];
    if (from) {
        const home = stops.indexOf(from);
        if (home < 0 || stop < 0) throw new Error(`The map has no ${from} or no ${work}.`);
        const [walk, hex] = nearestArea(walks, home);
        // Allow no longer walk, so that nobody uses another station instead.
        const { legs, scheduled_mins, p50_mins, p90_mins } = router.explain_hex_with_access(
            hex, stop, direction, hours * 60 + mins, trips, draws, 42n, 0, walk,
        );
        const rides = [];
        let [leave, arrive, walked] = [null, null, 0];
        for (const leg of legs) {
            if (leg.kind === 'Transit') {
                rides.push([leg.route_name, walked]);
                leave ??= leg.departure_mins;
                arrive = leg.arrival_mins;
                walked = 0;
            } else walked += leg.duration_mins;
        }
        if (!rides.length || p90_mins === 65535) return null;
        // Leave out the walks to the first platform and from the last.
        const outside = scheduled_mins - (arrive - leave);
        return { leave, typical: p50_mins - outside, bad: p90_mins - outside, rides };
    }
    if (area === undefined) {
        if (stop < 0) return {};
        const times = router.query_isochrone_with_access(
            stop, direction, hours * 60 + mins, trips, draws, 42n, 0, 30,
        )[draws ? 'p90_mins' : 'scheduled_mins'];
        return Object.fromEntries(areas.map((hex, i) => [hex, times[i]]).filter(([, t]) => t < 65535));
    }
    const hex = areas.indexOf(BigInt(`0x${area}`));
    if (hex < 0 || stop < 0) return null;
    const { scheduled_mins } = router.explain_hex_with_access(
        hex, stop, direction, hours * 60 + mins, trips, 0, 42n, 0, 30,
    );
    if (!Number.isInteger(scheduled_mins)) throw new Error('The engine gave no minutes.');
    return scheduled_mins === 65535 ? null : scheduled_mins;
});

// Find the parts of a timetable, which engine/README.md describes.
function readTrips({ timetable, stops }) {
    const u16 = (start, i) => timetable.readUInt16LE(start + 2 * i);
    const u32 = (start, i) => timetable.readUInt32LE(start + 4 * i);
    const [numStops, routes, trips, calls, times, transfers, stopRoutes] = Array.from({ length: 7 }, (_, i) => u32(8, i));
    const routeCalls = 40 + 4 * numStops + 2 * stopRoutes;
    const routeTrips = routeCalls + 4 * (routes + 1);
    const callStops = routeTrips + 4 * (routes + 1) + 3 * routes;
    const tripTimes = callStops + 2 * calls;
    const tripWindows = tripTimes + 4 * (trips + 1);
    const departures = tripWindows + 3 * trips + 2 * times;
    const stopNames = departures + 2 * times + 4 * (numStops + 1) + 3 * transfers;
    const routeNames = stopNames + 4 * (numStops + 1) + u32(stopNames, numStops);
    const routeName = i => timetable.toString('utf8', ...[i, i + 1].map(n => routeNames + 4 * (routes + 1) + u32(routeNames, n)));
    const parts = { morning: 1, evening: 4, 'Saturday afternoon': 8, 'Saturday night': 2 };
    const lines = {};
    const trains = new Set();
    for (let route = 0; route < routes; route++) {
        const line = routeName(route).split(' to ')[0];
        for (let trip = u32(routeTrips, route); trip < u32(routeTrips, route + 1); trip++) {
            const windows = timetable[tripWindows + trip];
            for (const [part, bit] of Object.entries(parts)) {
                // High-speed trains have the same marks, times 16.
                if (windows & (17 * bit)) lines[`${line}, ${part}`] = (lines[`${line}, ${part}`] ?? 0) + 1;
            }
            if (!(windows & 5)) continue; // Not on a weekday.
            for (let call = u32(routeCalls, route), time = u32(tripTimes, trip); call < u32(routeCalls, route + 1); call++) {
                const mins = u16(departures, time++);
                const clock = [mins / 60, mins % 60].map(n => String(Math.floor(n)).padStart(2, '0')).join(':');
                // Drop the line that a platform's name ends with.
                trains.add(`${stops[u16(callStops, call)].replace(/ \([^()]*\)$/, '')} ${clock}`);
            }
        }
    }
    return { trains: [...trains], lines };
}
const { trains, lines } = readTrips(networks.false);
if (networks.true) Object.assign(lines, readTrips(networks.true).lines);
console.log(JSON.stringify({ minutes, trains, lines, stops: networks.false.stops }));
