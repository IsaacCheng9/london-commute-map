// Make web/src/worker/areaPlaces.json, the places that areas are named after,
// from OpenStreetMap. Refreshing it is optional, and can rename some areas.
//
// Usage: node area_places.mjs <folder of map data> <folder of engine> < places.json
//
// Get places.json from OpenStreetMap first, such as with:
//   curl -A 'place-name-check/1.0' https://overpass-api.de/api/interpreter -o places.json \
//     --data-urlencode 'data=[out:json][timeout:180];node[name]
//     [place~"^(city|town|suburb|village|quarter|neighbourhood|hamlet)$"]
//     (50.85,-1.15,52.15,0.95);out;'

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../web/node_modules/vite/dist/node/index.js';

// Count a less important kind of place as further away, in metres.
const KINDS = { city: -300, town: -300, suburb: 0, village: 0, quarter: 200, neighbourhood: 350, hamlet: 350 };

const [data, engineFolder] = process.argv.slice(2).map(path => resolve(path));
const bindings = await import(pathToFileURL(resolve(engineFolder, 'router_wasm.js')));
await bindings.default({ module_or_path: readFileSync(resolve(engineFolder, 'router_wasm_bg.wasm')) });
const web = fileURLToPath(new URL('../web', import.meta.url));
const vite = await createServer({ root: web, server: { middlewareMode: true, ws: false }, appType: 'custom', optimizeDeps: { noDiscovery: true } });
const { loadRemoteSnapshots } = await vite.ssrLoadModule('/src/worker/snapshotClient.ts');
const { WasmEngine } = await vite.ssrLoadModule('/src/worker/wasmEngine.ts');
const loaded = await loadRemoteSnapshots(data, async url => {
    try {
        return new Response(readFileSync(url));
    } catch {
        return new Response(null, { status: 404 });
    }
});
const engine = new WasmEngine(bindings, (await loaded.complete) ?? loaded);

const stations = new Set([...engine.stopCoordsByName.keys()].map(name => name.replace(/ \(.*/, '')));
const starts = new Set([...stations].flatMap(name => name.split(' ').map((_, i, words) => words.slice(0, i + 1).join(' '))));
const places = JSON.parse(readFileSync(0, 'utf8')).elements
    .filter(({ tags }) => tags.name !== 'London')
    .map(({ lat, lon, tags: { name, place, wikidata } }) => {
        // People know a place less well if it has no station or encyclopaedia entry.
        const extra = (wikidata ? 0 : 450) + (stations.has(name) ? 0 : starts.has(name) ? 100 : 350);
        return [name, Number(lat.toFixed(5)), Number(lon.toFixed(5)), KINDS[place] + extra];
    });
// Leave out the places that no area is named after.
const used = new Set(engine.getAreaPlaces(places).places);
const rows = places.filter((_, i) => used.has(i)).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x - y));
writeFileSync(resolve(web, 'src/worker/areaPlaces.json'), `[\n${rows.map(row => JSON.stringify(row)).join(',\n')}\n]\n`);
console.log(`Kept ${rows.length} of ${places.length} places.`);
await vite.close();
