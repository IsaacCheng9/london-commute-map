import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = resolve(process.argv[2]);
const read = name => readFileSync(resolve(dir, name));
const { default: init, WasmRouter } = await import(pathToFileURL(resolve(dir, 'router_wasm.js')));
await init({ module_or_path: read('router_wasm_bg.wasm') });

const walks = read('h3_walks.bin');
const router = WasmRouter.from_snapshots(read('timetable.bin'), read('delays.bin'), walks, read('rents.bin'));
try {
    const query = [0, 0, 540, 1, 10, 42n];
    const iso = router.query_isochrone(...query);
    assert.equal(iso.num_hexes, router.num_hexes());
    const hatfield = 0x89195db0973ffffn;
    const indices = Array.from({ length: iso.num_hexes }, (_, i) => walks.readBigUInt64LE(20 + 8 * i));
    const index = indices.indexOf(hatfield);
    assert.ok(index >= 0);
    const explanation = router.explain_hex(index, ...query);
    assert.equal(explanation.h3_index, hatfield);
    assert.equal(explanation.hex_index, BigInt(index));
    assert.equal(explanation.best_station_name, 'Hatfield');
    assert.equal(explanation.scheduled_mins, iso.scheduled_mins[index]);
} finally {
    router.free();
}
