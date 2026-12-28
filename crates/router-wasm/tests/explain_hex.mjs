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

    // Arrive-By leaves hexes unreachable only for the second pin, and
    // Depart-After only for the first, so both sides must propagate.
    const unreachable = 0xffff;
    const pins = [5, 16];
    assert.deepEqual(pins.map(pin => router.stop_name(pin)), ['Paddington', 'Leicester Square']);
    for (const args of [[0, 540, 1, 10, 42n], [1, 1410, 2, 10, 42n]]) {
        const [a, b] = pins.map(pin => router.query_isochrone(pin, ...args));
        const dual = router.query_dual_isochrone(...pins, ...args);
        assert.equal(dual.num_hexes, router.num_hexes());
        for (const key of ['scheduled_mins', 'p50_mins', 'p90_mins']) {
            const expected = a[key].map((mins, i) => Math.max(mins, b[key][i]));
            assert.notDeepEqual(a[key], expected);
            assert.notDeepEqual(b[key], expected);
            assert.ok(expected.some((mins, i) => mins === unreachable && a[key][i] !== b[key][i]));
            assert.deepEqual(dual[key], expected);
        }
    }
} finally {
    router.free();
}
