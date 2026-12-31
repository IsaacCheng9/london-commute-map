// Read journey times and trains from the map's data, for check_times.py.
//
// Usage: node map_times.mjs <folder of engine and map data> < journeys.json
//
// Print { minutes, trains }: the scheduled minutes for each journey, or null
// for no route, and each weekday departure, such as "Orpington 07:20".

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const folder = resolve(process.argv[2]);
const read = name => readFileSync(resolve(folder, name));
const { default: init, WasmRouter } = await import(pathToFileURL(resolve(folder, 'router_wasm.js')));
await init({ module_or_path: read('router_wasm_bg.wasm') });

function load(suffix) {
    const timetable = read(`timetable${suffix}.bin`);
    const walks = read(`h3_walks${suffix}.bin`);
    const router = WasmRouter.from_snapshots(timetable, read('delays.bin'), walks, read('rents.bin'));
    const areas = Array.from({ length: router.num_hexes() }, (_, i) => walks.readBigUInt64LE(20 + 8 * i));
    const stops = Array.from({ length: router.num_stops() }, (_, i) => router.stop_name(i));
    return { timetable, router, areas, stops };
}

const networks = { false: load(''), true: load('_buses') };
const minutes = JSON.parse(readFileSync(0, 'utf8')).map(({ area, work, time, buses }) => {
    const { router, areas, stops } = networks[buses];
    const hex = areas.indexOf(BigInt(`0x${area}`));
    const stop = stops.indexOf(work);
    if (hex < 0 || stop < 0) return null;
    const [hours, mins] = time.split(':').map(Number);
    // Arrive by a morning time (0) or leave at an evening one (1), using that
    // part of the timetable (1 or 4). As on the map, walk up to 30 minutes.
    const [direction, trips] = hours < 12 ? [0, 1] : [1, 4];
    const { scheduled_mins } = router.explain_hex_with_access(
        hex, stop, direction, hours * 60 + mins, trips, 0, 42n, 0, 30,
    );
    if (!Number.isInteger(scheduled_mins)) throw new Error('The engine gave no minutes.');
    return scheduled_mins === 65535 ? null : scheduled_mins;
});

// Find the parts of timetable.bin, which engine/README.md describes.
const { timetable, stops } = networks.false;
const u16 = (start, i) => timetable.readUInt16LE(start + 2 * i);
const u32 = (start, i) => timetable.readUInt32LE(start + 4 * i);
const [numStops, routes, trips, calls, times, , stopRoutes] = Array.from({ length: 7 }, (_, i) => u32(8, i));
const routeCalls = 40 + 4 * numStops + 2 * stopRoutes;
const routeTrips = routeCalls + 4 * (routes + 1);
const callStops = routeTrips + 4 * (routes + 1) + 3 * routes;
const tripTimes = callStops + 2 * calls;
const tripWindows = tripTimes + 4 * (trips + 1);
const departures = tripWindows + 3 * trips + 2 * times;
const trains = new Set();
for (let route = 0; route < routes; route++) {
    for (let trip = u32(routeTrips, route); trip < u32(routeTrips, route + 1); trip++) {
        if (!(timetable[tripWindows + trip] & 5)) continue; // Not on a weekday.
        for (let call = u32(routeCalls, route), time = u32(tripTimes, trip); call < u32(routeCalls, route + 1); call++) {
            const mins = u16(departures, time++);
            const clock = [mins / 60, mins % 60].map(n => String(Math.floor(n)).padStart(2, '0')).join(':');
            // Drop the line that a platform's name ends with.
            trains.add(`${stops[u16(callStops, call)].replace(/ \([^()]*\)$/, '')} ${clock}`);
        }
    }
}
console.log(JSON.stringify({ minutes, trains: [...trains] }));
