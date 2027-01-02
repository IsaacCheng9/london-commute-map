import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = resolve(process.argv[2]);
const read = name => readFileSync(resolve(dir, name));
const { default: init, LateTrains, WasmRouter } = await import(pathToFileURL(resolve(dir, 'router_wasm.js')));
await init({ module_or_path: read('router_wasm_bg.wasm') });

const late = new LateTrains(read('timetable.bin'));
try {
    // Leave King's Cross at 00:55, 00:25 or 23:55, 30 minutes from Hatfield.
    const nights = late.journeys_home(Uint16Array.of(1), 0, 2, undefined);
    assert.deepEqual(nights, Uint16Array.of(1495, 1525, 1465, 1495, 1435, 1465));
    assert.throws(() => late.journeys_home(Uint16Array.of(65535), 0, 2, undefined));
    assert.throws(() => new LateTrains(new Uint8Array(4)), /late timetable/);
} finally {
    late.free();
}

const walks = read('h3_walks.bin');
const router = WasmRouter.from_snapshots(read('timetable.bin'), read('delays.bin'), walks, read('rents.bin'));
try {
    const query = [0, 0, 540, 1, 10, 42n];
    const iso = router.query_isochrone(...query);
    assert.equal(iso.num_hexes, router.num_hexes());
    for (const key of ['scheduled_mins', 'p50_mins', 'p90_mins']) {
        assert.ok(iso[key] instanceof Uint16Array, `expected ${key} to be Uint16Array`);
    }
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
            assert.ok(dual[key] instanceof Uint16Array, `expected dual ${key} to be Uint16Array`);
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

    // Close every route that Hatfield's journey rides, then none of them.
    const routeNames = router.route_names();
    const rides = explanation.legs.map(leg => leg.route_name).filter(Boolean);
    const closed = routeNames.flatMap((name, i) => (rides.includes(name) ? [i] : []));
    assert.ok(closed.length > 0);
    const [backup, usual] = [closed, []].map(routes =>
        router.explain_hex_without_routes(index, 0, 0, 540, 1, 0, 30, undefined, Uint16Array.from(routes)));
    assert.equal(backup.h3_index, hatfield);
    assert.ok(backup.scheduled_mins > explanation.scheduled_mins);
    assert.ok(backup.legs.every(leg => !rides.includes(leg.route_name)));
    assert.deepEqual(usual.legs, explanation.legs);

    // Leaving out no stations gives the same journey, and all of them none.
    const byStation = leftOut => router.explain_hex_by_other_station(
        index, 0, 0, 540, 1, 10, 42n, 0, 30, undefined, Uint16Array.from(leftOut), 0);
    const allStops = Array.from({ length: router.num_stops() }, (_, i) => i);
    assert.deepEqual(byStation([]).legs, explanation.legs);
    assert.equal(byStation([]).best_station_name, explanation.best_station_name);
    assert.equal(byStation(allStops).best_station_name, undefined);

    // A workplace in Hatfield's area ends with an unnamed walk from its station.
    const workplace = router.workplace_stop(hatfield);
    assert.equal(workplace, router.num_stops());
    assert.equal(router.workplace_stop(1n), undefined);
    const evening = [workplace, 0, 1140, 4, 10, 42n];
    const toHatfield = router.query_isochrone(...evening);
    const home = toHatfield.scheduled_mins.findIndex((mins, i) => i !== index && mins < unreachable);
    const walk = router.explain_hex(home, ...evening).legs.at(-1);
    assert.equal(walk.from_stop_name, 'Hatfield');
    assert.equal(walk.to_stop_name, '');
    assert.equal(walk.duration_mins, explanation.walk_mins);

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
    // Compare trains, not times: the wait before the chosen time is not
    // counted, and the sample trains repeat, so 08:30 and 09:00 can take equally
    // long.
    assert.ok(morning0830.detail.legs.at(-1).arrival_mins > 480);
    assert.notEqual(
        morning0830.detail.legs[0].departure_mins,
        explanation.legs[0].departure_mins,
    );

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

    // Exercise access-mode and max-access exports before and after load_cycles.
    assert.equal(router.has_cycles(), false);
    assert.equal(router.num_hexes_for_access(0), router.num_hexes());
    const walkH3Indices = router.hex_h3_indices_for_access(0);
    assert.ok(walkH3Indices instanceof BigUint64Array);
    assert.equal(typeof walkH3Indices[index], 'bigint');
    assert.deepEqual(Array.from(walkH3Indices), indices);

    // Cycle modes throw cleanly before load_cycles is called.
    for (const badMode of [1, 2]) {
        assert.throws(() => router.num_hexes_for_access(badMode), /cycles table not loaded/);
        assert.throws(() => router.hex_h3_indices_for_access(badMode), /cycles table not loaded/);
        assert.throws(
            () => router.query_isochrone_with_access(...query, badMode, 15),
            /cycles table not loaded/,
        );
        assert.throws(
            () => router.query_dual_isochrone_with_access(...pins, 0, 540, 1, 10, 42n, badMode, 15),
            /cycles table not loaded/,
        );
        assert.throws(
            () => router.explain_hex_with_access(index, ...query, badMode, 15),
            /cycles table not loaded/,
        );
    }

    // Invalid access_mode and walks over 45 minutes throw cleanly.
    assert.throws(() => router.num_hexes_for_access(7), /invalid access_mode/);
    assert.throws(() => router.hex_h3_indices_for_access(7), /invalid access_mode/);
    assert.throws(() => router.query_isochrone_with_access(...query, 7, 15), /invalid access_mode/);
    assert.throws(
        () => router.query_dual_isochrone_with_access(...pins, 0, 540, 1, 10, 42n, 7, 15),
        /invalid access_mode/,
    );
    assert.throws(
        () => router.explain_hex_with_access(index, ...query, 7, 15),
        /invalid access_mode/,
    );
    assert.throws(() => router.query_isochrone_with_access(...query, 0, 46), /max_access_mins/);
    assert.throws(
        () => router.query_dual_isochrone_with_access(...pins, 0, 540, 1, 10, 42n, 0, 46),
        /max_access_mins/,
    );
    assert.throws(
        () => router.explain_hex_with_access(index, ...query, 0, 46),
        /max_access_mins/,
    );

    // Mode 0 with max_access_mins = 30 matches legacy single, dual, and explain methods.
    const walkIso30 = router.query_isochrone_with_access(...query, 0, 30);
    assert.deepEqual(walkIso30, iso);
    assert.deepEqual(router.query_isochrone_with_access(...query, 0, 45), iso);

    const legacyDual = router.query_dual_isochrone(...pins, 0, 540, 1, 10, 42n);
    const walkDual30 = router.query_dual_isochrone_with_access(...pins, 0, 540, 1, 10, 42n, 0, 30);
    assert.deepEqual(walkDual30, legacyDual);

    const walkDetail30 = router.explain_hex_with_access(index, ...query, 0, 30);
    assert.equal(typeof walkDetail30.h3_index, 'bigint');
    assert.equal(walkDetail30.h3_index, hatfield);
    assert.equal(walkDetail30.hex_index, BigInt(index));
    assert.equal(walkDetail30.access_mode, 'walk');
    const { access_mode: _walkMode, ...walkDetailWithoutMode } = walkDetail30;
    assert.deepEqual(walkDetailWithoutMode, explanation);

    // Build a valid LCMW v1 cycles table by halving every edge duration in h3_walks.bin.
    const numHexes = walks.readUInt32LE(8);
    const numStations = walks.readUInt32LE(12);
    const numEdges = walks.readUInt32LE(16);
    const edgeWalkMinsOffset = 20 + 8 * numHexes + 4 * (numStations + 1) + 2 * numEdges;
    assert.equal(edgeWalkMinsOffset + numEdges, walks.length);
    const cycles = Buffer.from(walks);
    for (let i = 0; i < numEdges; i += 1) {
        cycles[edgeWalkMinsOffset + i] = Math.floor(walks[edgeWalkMinsOffset + i] / 2);
    }

    assert.throws(() => router.num_hexes_for_access(3), /drives table not loaded/);
    router.load_drives(cycles);
    router.load_cycles(cycles);
    assert.equal(router.has_cycles(), true);
    for (const [mode, mins] of [[1, 31], [2, 46], [4, 21]]) {
        assert.throws(() => router.query_isochrone_with_access(...query, mode, mins), /max_access_mins/);
    }

    // Verify all the access modes return consistent indices, isochrones, dual overlaps, and explanations.
    const expectedModes = [
        [0, 'walk', 5],
        [1, 'cycle', 2],
        [2, 'cycle', 2],
        // Driving saves only 3 minutes here, which isn't worth the parking.
        [3, 'walk', 5],
        [4, 'drive', 2],
        [5, 'cycle', 2],
        [6, 'cycle', 2],
    ];
    for (const [accessMode, expectedModeName, expectedAccessMins] of expectedModes) {
        assert.equal(router.num_hexes_for_access(accessMode), numHexes);
        const h3Indices = router.hex_h3_indices_for_access(accessMode);
        assert.ok(h3Indices instanceof BigUint64Array);
        assert.equal(typeof h3Indices[index], 'bigint');
        assert.deepEqual(Array.from(h3Indices), indices);

        const accessIso = router.query_isochrone_with_access(...query, accessMode, 15);
        assert.equal(accessIso.num_hexes, numHexes);
        const accessDetail = router.explain_hex_with_access(index, ...query, accessMode, 15);
        assert.equal(typeof accessDetail.h3_index, 'bigint');
        assert.equal(accessDetail.h3_index, hatfield);
        assert.equal(accessDetail.hex_index, BigInt(index));
        assert.equal(accessDetail.best_station_name, 'Hatfield');
        assert.equal(accessDetail.access_mode, expectedModeName);
        assert.equal(accessDetail.walk_mins, expectedAccessMins);
        assert.equal(accessDetail.scheduled_mins, accessIso.scheduled_mins[index]);
        assert.equal(accessDetail.p50_mins, accessIso.p50_mins[index]);
        assert.equal(accessDetail.p90_mins, accessIso.p90_mins[index]);

        const [pinA, pinB] = pins.map(pin =>
            router.query_isochrone_with_access(pin, 0, 540, 1, 10, 42n, accessMode, 15),
        );
        const accessDual = router.query_dual_isochrone_with_access(
            ...pins,
            0,
            540,
            1,
            10,
            42n,
            accessMode,
            15,
        );
        assert.equal(accessDual.num_hexes, numHexes);
        for (const key of ['scheduled_mins', 'p50_mins', 'p90_mins']) {
            const expected = pinA[key].map((mins, i) => Math.max(mins, pinB[key][i]));
            assert.deepEqual(accessDual[key], expected);
        }
    }

    // Verify cutoff pruning works per mode (Hatfield is 5m walk vs 2m cycle).
    const walkCutoff4 = router.explain_hex_with_access(index, ...query, 0, 4);
    assert.equal(walkCutoff4.scheduled_mins, unreachable);
    assert.equal(walkCutoff4.access_mode, undefined);

    const cycleCutoff4 = router.explain_hex_with_access(index, ...query, 1, 4);
    assert.equal(cycleCutoff4.access_mode, 'cycle');
    assert.equal(cycleCutoff4.walk_mins, 2);
    assert.equal(cycleCutoff4.scheduled_mins, iso.scheduled_mins[index] - 3);
} finally {
    router.free();
}
