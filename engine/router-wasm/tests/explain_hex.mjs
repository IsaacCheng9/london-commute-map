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

    // Verify hub stop IDs in the updated sample fixture.
    assert.equal(router.stop_name(0), "King's Cross St. Pancras");
    assert.equal(router.stop_name(18), 'London Bridge');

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

    const assertReachableHatfield = queryArgs => {
        const result = router.query_isochrone(...queryArgs);
        assert.equal(result.num_hexes, router.num_hexes());
        assert.ok(result.scheduled_mins[index] < unreachable);

        const detail = router.explain_hex(index, ...queryArgs);
        assert.equal(detail.h3_index, hatfield);
        assert.equal(detail.hex_index, BigInt(index));
        assert.equal(detail.best_station_name, 'Hatfield');
        assert.equal(detail.scheduled_mins, result.scheduled_mins[index]);
        assert.equal(detail.p50_mins, result.p50_mins[index]);
        assert.equal(detail.p90_mins, result.p90_mins[index]);
        assert.ok(Array.isArray(detail.legs) && detail.legs.length > 0);
        return { result, detail };
    };

    // Exercise weekday evening Depart-After from King's Cross and London Bridge.
    const eveningPins = [0, 18];
    const eveningArgs = [1, 1050, 4, 10, 42n];
    const [
        { result: eveningA, detail: eveningDetailA },
        { result: eveningB, detail: eveningDetailB },
    ] = eveningPins.map(pin => assertReachableHatfield([pin, ...eveningArgs]));
    const eveningDual = router.query_dual_isochrone(...eveningPins, ...eveningArgs);
    assert.equal(eveningDual.num_hexes, router.num_hexes());
    for (const key of ['scheduled_mins', 'p50_mins', 'p90_mins']) {
        const expected = eveningA[key].map((mins, i) => Math.max(mins, eveningB[key][i]));
        assert.notDeepEqual(eveningA[key], expected);
        assert.notDeepEqual(eveningB[key], expected);
        assert.ok(expected.some(mins => mins < unreachable));
        assert.deepEqual(eveningDual[key], expected);
    }

    // Exercise non-default morning (08:30) and evening (18:00) target times.
    const morning0830 = assertReachableHatfield([0, 0, 510, 1, 10, 42n]);
    assert.ok(morning0830.detail.legs.at(-1).arrival_mins <= 510);
    assert.notDeepEqual(morning0830.result.scheduled_mins, iso.scheduled_mins);

    for (const [pin, baselineResult, baselineDetail] of [
        [0, eveningA, eveningDetailA],
        [18, eveningB, eveningDetailB],
    ]) {
        const evening1800 = assertReachableHatfield([pin, 1, 1080, 4, 10, 42n]);
        assert.ok(evening1800.detail.legs[0].departure_mins >= 1080);
        assert.notEqual(
            evening1800.detail.legs[0].departure_mins,
            baselineDetail.legs[0].departure_mins,
        );
        assert.notDeepEqual(evening1800.result.scheduled_mins, baselineResult.scheduled_mins);
    }
} finally {
    router.free();
}
