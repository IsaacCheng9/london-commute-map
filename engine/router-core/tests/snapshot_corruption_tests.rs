//! Table-driven corrupt-snapshot tests asserting the exact decoder error.
//!
//! Each valid base table is tiny, so byte offsets below come straight from the
//! documented v1 layout. Base values sit on their limits where one exists (walk
//! 30 min, cancel 10000 bps, equal quantiles), so the valid decode also proves
//! that the limits are inclusive.

#![forbid(unsafe_code)]

use std::fmt::Debug;

use router_core::fixtures::TimetableBuilder;
use router_core::snapshot::{
    DelayTable, MAGIC_DELAYS, MAGIC_RENTS, MAGIC_TIMETABLE, MAGIC_WALKS, MAX_HEXES, MAX_ROUTES,
    MAX_STOP_TIME_MINS, MAX_STOPS, NO_DELAY_PROFILE, NOT_SERVED, RentTable, SnapshotError,
    Timetable, TransitMode, WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM, WalkTable,
};

const H3_LOW: u64 = 0x0891_94ad_1683_ffff;
const H3_HIGH: u64 = 0x0891_94ad_229b_ffff;
const H3_TOP: u64 = 0x0891_95da_4d8f_ffff;

const NONZERO_START: &str = "first offset must be 0";
const DECREASING: &str = "offsets must be monotonically non-decreasing";
const WRONG_TOTAL: &str = "final offset does not match item count";

/// Byte offset, replacement bytes, and the error decoding must then return.
type ByteCase<'a> = (usize, &'a [u8], SnapshotError);

/// In-memory mutation and the error validation must then return.
type FieldCase<T> = (fn(&mut T), SnapshotError);

fn assert_patches_rejected<T: Debug + PartialEq>(
    decode: fn(&[u8]) -> Result<T, SnapshotError>,
    valid: &[u8],
    cases: &[ByteCase],
) {
    decode(valid).expect("base snapshot must decode");
    for (at, patch, expected) in cases {
        let mut bytes = valid.to_vec();
        bytes[*at..at + patch.len()].copy_from_slice(patch);
        assert_eq!(
            decode(&bytes).as_ref(),
            Err(expected),
            "patch {patch:?} at byte {at}"
        );
    }
}

/// Check one trailing byte and a body truncated by one byte.
fn assert_wrong_lengths_rejected<T: Debug + PartialEq>(
    decode: fn(&[u8]) -> Result<T, SnapshotError>,
    valid: &[u8],
) {
    let expected = valid.len();
    let trailing = [valid, &[0]].concat();
    for bytes in [&trailing[..], &valid[..expected - 1]] {
        let actual = bytes.len();
        assert_eq!(
            decode(bytes),
            Err(SnapshotError::LengthMismatch { expected, actual })
        );
    }
}

fn assert_fields_rejected<T: Clone>(
    valid: &T,
    validate: fn(&T) -> Result<(), SnapshotError>,
    cases: &[FieldCase<T>],
) {
    for (mutate, expected) in cases {
        let mut table = valid.clone();
        mutate(&mut table);
        assert_eq!(validate(&table).as_ref(), Err(expected));
    }
}

fn bad_magic(expected: [u8; 4]) -> SnapshotError {
    SnapshotError::InvalidMagic {
        expected,
        actual: *b"XXXX",
    }
}

const fn bad_version() -> SnapshotError {
    SnapshotError::UnsupportedVersion {
        expected: 1,
        actual: 2,
    }
}

const fn bad_csr(field: &'static str, detail: &'static str) -> SnapshotError {
    SnapshotError::InvalidCsrOffsets { field, detail }
}

const fn out_of_bounds(
    field: &'static str,
    index: usize,
    value: usize,
    limit: usize,
) -> SnapshotError {
    SnapshotError::IndexOutOfBounds {
        field,
        index,
        value,
        limit,
    }
}

const fn bad_length(field: &'static str, expected: usize, actual: usize) -> SnapshotError {
    SnapshotError::InvalidArrayLength {
        field,
        expected,
        actual,
    }
}

const fn bad_count(field: &'static str, max: usize) -> SnapshotError {
    SnapshotError::CountOutOfRange {
        field,
        value: max + 1,
        max,
    }
}

fn small_walks() -> WalkTable {
    WalkTable {
        flags: 0,
        hex_h3_indices: vec![H3_LOW, H3_HIGH],
        station_edge_offsets: vec![0, 2, 4],
        edge_hex_ids: vec![0, 1, 0, 1],
        edge_walk_mins: vec![2, 3, 4, 30],
    }
}

fn small_rents() -> RentTable {
    RentTable {
        flags: 0,
        hex_h3_indices: vec![H3_LOW, H3_HIGH],
        median_rent_gbp: vec![2_000, 0],
        median_rent_1bed_gbp: vec![1_550, 0],
        median_rent_2bed_gbp: vec![2_100, 0],
        median_rent_3bed_gbp: vec![2_700, 0],
        median_price_k_gbp: vec![500, 0],
        price_sales_count: vec![14, 0],
        last_sold_days: vec![20_100, 0],
    }
}

fn small_delays() -> DelayTable {
    DelayTable {
        flags: 0,
        p_cancel_bps: vec![0, 10_000],
        delay_quantiles_s: [[0; 9], [-60, 0, 0, 30, 60, 90, 120, 300, 600]].concat(),
    }
}

/// Build two stops, one route with two trips, and one transfer.
fn small_timetable() -> Timetable {
    let mut b = TimetableBuilder::new();
    let from = b.add_stop("A");
    let to = b.add_stop("B");
    let route = b.add_route("R", TransitMode::Tube, 1, vec![from, to]);
    for start in [480, 500] {
        let times = vec![start, start + 10];
        b.add_trip(
            route,
            WINDOW_WEEKDAY_AM,
            NO_DELAY_PROFILE,
            times.clone(),
            times,
        );
    }
    b.add_transfer(from, to, 5);
    b.build().unwrap()
}

/// The Python writer in `etl/` is tested against the same file, so this keeps
/// both sides on one byte layout.
#[test]
fn timetable_bytes_match_shared_golden_file() {
    let golden = include_bytes!("golden/timetable.bin");
    let mut b = TimetableBuilder::new();
    let stops = ["A", "B", "C"].map(|name| b.add_stop(name));
    let route = b.add_route("R", TransitMode::Dlr, 1, stops.to_vec());
    for (window, start) in [(WINDOW_WEEKDAY_AM, 480), (WINDOW_WEEKDAY_PM, 1000)] {
        b.add_trip(
            route,
            window,
            NO_DELAY_PROFILE,
            vec![start, start + 8, start + 20],
            vec![start + 1, start + 10, start + 20],
        );
    }
    b.add_transfer(stops[0], stops[1], 5);
    b.add_transfer(stops[0], stops[2], 9);
    b.add_transfer(stops[2], stops[0], 7);
    assert_eq!(b.build().unwrap().to_bytes().unwrap(), golden);
}

/// The shared legacy LCMR v2 golden file (also tested in `etl/` and `web/`)
/// must decode compatibly with zeroed sold-price sample metadata.
#[test]
fn rent_v2_golden_file_decodes_compatibly() {
    let golden = include_bytes!("golden/rents_v2.bin");
    let expected = RentTable {
        price_sales_count: vec![0, 0],
        last_sold_days: vec![0, 0],
        ..small_rents()
    };
    let decoded = RentTable::from_bytes(golden).unwrap();
    assert_eq!(decoded, expected);
    let record = decoded.lookup_bands(H3_LOW).unwrap();
    assert_eq!(record.price_sales_count, None);
    assert_eq!(record.last_sold_days, None);
}

/// The Python writer in `etl/` and TypeScript reader in `web/` are tested
/// against the same LCMW v1 file, keeping all three languages byte-identical.
#[test]
fn walk_v1_bytes_match_shared_golden_file() {
    let golden = include_bytes!("golden/walks_v1.bin");
    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: vec![H3_LOW, H3_HIGH, H3_TOP],
        station_edge_offsets: vec![0, 2, 2, 3],
        edge_hex_ids: vec![0, 2, 1],
        edge_walk_mins: vec![0, 12, 20],
    };
    assert_eq!(walks.to_bytes().unwrap(), golden);
    assert_eq!(WalkTable::from_bytes(golden).unwrap(), walks);
}

/// The Python writer in `etl/` and TypeScript reader in `web/` are tested
/// against the same LCMD v1 file, keeping all three languages byte-identical.
#[test]
fn delay_v1_bytes_match_shared_golden_file() {
    let golden = include_bytes!("golden/delays_v1.bin");
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![0, 425],
        delay_quantiles_s: [
            [-45, -15, 0, 15, 30, 60, 120, 240, 480],
            [-120, 0, 30, 90, 180, 300, 540, 900, 1_800],
        ]
        .concat(),
    };
    assert_eq!(delays.to_bytes().unwrap(), golden);
    assert_eq!(DelayTable::from_bytes(golden).unwrap(), delays);
}

#[test]
fn walk_bytes_report_exact_corruption() {
    let valid = small_walks().to_bytes().unwrap();
    assert_eq!(valid.len(), 60);
    assert_wrong_lengths_rejected(WalkTable::from_bytes, &valid);

    // Header 0, H3 cells 20, station offsets 36, hex IDs 48, walk mins 56.
    assert_patches_rejected(
        WalkTable::from_bytes,
        &valid,
        &[
            (0, b"XXXX", bad_magic(MAGIC_WALKS)),
            (4, &[2, 0], bad_version()),
            (6, &[1, 0], SnapshotError::UnsupportedWalkFlags { flags: 1 }),
            (8, &[0, 0, 1, 0], bad_count("num_hexes", MAX_HEXES)),
            (
                28,
                &H3_LOW.to_le_bytes(),
                SnapshotError::HexIndicesNotStrictlyAscending { index: 1 },
            ),
            (36, &[1], bad_csr("station_edge_offsets", NONZERO_START)),
            (40, &[5], bad_csr("station_edge_offsets", DECREASING)),
            (44, &[3], bad_csr("station_edge_offsets", WRONG_TOTAL)),
            (50, &[2, 0], out_of_bounds("edge_hex_ids", 1, 2, 2)),
            // Repeat hex 1 within the second station.
            (
                52,
                &[1, 0],
                SnapshotError::WalkEdgesNotStrictlyAscending { station_id: 1 },
            ),
            (
                58,
                &[46],
                SnapshotError::WalkMinsOutOfRange {
                    edge_index: 2,
                    value: 46,
                },
            ),
        ],
    );
}

#[test]
fn rent_bytes_report_exact_corruption() {
    let valid = small_rents().to_bytes().unwrap();
    assert_eq!(valid.len(), 56);
    assert_wrong_lengths_rejected(RentTable::from_bytes, &valid);

    // Header 0, H3 cells 12.
    assert_patches_rejected(
        RentTable::from_bytes,
        &valid,
        &[
            (0, b"XXXX", bad_magic(MAGIC_RENTS)),
            (
                4,
                &[0, 0],
                SnapshotError::UnsupportedVersion {
                    expected: 3,
                    actual: 0,
                },
            ),
            (
                4,
                &[4, 0],
                SnapshotError::UnsupportedVersion {
                    expected: 3,
                    actual: 4,
                },
            ),
            // Patching a v3 payload's version byte down to 1 fails exact v1 length (36 != 56).
            (
                4,
                &[1, 0],
                SnapshotError::LengthMismatch {
                    expected: 36,
                    actual: 56,
                },
            ),
            // Patching a v3 payload's version byte down to 2 fails exact v2 length (48 != 56).
            (
                4,
                &[2, 0],
                SnapshotError::LengthMismatch {
                    expected: 48,
                    actual: 56,
                },
            ),
            (6, &[1, 0], SnapshotError::UnsupportedRentFlags { flags: 1 }),
            (
                20,
                &H3_LOW.to_le_bytes(),
                SnapshotError::HexIndicesNotStrictlyAscending { index: 1 },
            ),
        ],
    );
}

#[test]
fn delay_bytes_report_exact_corruption() {
    let valid = small_delays().to_bytes().unwrap();
    assert_eq!(valid.len(), 52);
    assert_wrong_lengths_rejected(DelayTable::from_bytes, &valid);

    // Header 0, cancel bps 12, quantiles 16 (18 bytes per profile).
    assert_patches_rejected(
        DelayTable::from_bytes,
        &valid,
        &[
            (0, b"XXXX", bad_magic(MAGIC_DELAYS)),
            (4, &[2, 0], bad_version()),
            (
                14,
                &10_001u16.to_le_bytes(),
                SnapshotError::CancelBpsOutOfRange {
                    profile_id: 1,
                    value: 10_001,
                },
            ),
            // Drop the last quantile of profile 1 from 600 s to 299 s.
            (
                50,
                &299i16.to_le_bytes(),
                SnapshotError::DelayQuantilesNotMonotonic {
                    profile_id: 1,
                    quantile_index: 8,
                },
            ),
        ],
    );
}

#[test]
fn timetable_bytes_report_exact_corruption() {
    let valid = small_timetable().to_bytes().unwrap();
    assert_eq!(valid.len(), 147);

    // Header 0, stop route offsets 36, stop routes 48, route stop offsets 52,
    // route trip offsets 60, modes 68, line IDs 69, route stops 71, trip
    // offsets 75, windows 87, profiles 89, arrivals 93, departures 101,
    // transfer offsets 109, transfer stops 121, transfer mins 123, stop name
    // offsets 124, stop names 136, route name offsets 138, route names 146.
    assert_patches_rejected(
        Timetable::from_bytes,
        &valid,
        &[
            (0, b"XXXX", bad_magic(MAGIC_TIMETABLE)),
            (4, &[2, 0], bad_version()),
            (8, &[0, 0, 1, 0], bad_count("num_stops", MAX_STOPS)),
            (12, &[0, 0, 1, 0], bad_count("num_routes", MAX_ROUTES)),
            (36, &[1], bad_csr("stop_route_offsets", NONZERO_START)),
            (50, &[1, 0], out_of_bounds("stop_routes", 1, 1, 1)),
            (52, &[1], bad_csr("route_stop_offsets", NONZERO_START)),
            (60, &[1], bad_csr("route_trip_offsets", NONZERO_START)),
            (68, &[8], SnapshotError::InvalidRouteMode { mode: 8 }),
            (73, &[2, 0], out_of_bounds("route_stops", 1, 2, 2)),
            (75, &[1], bad_csr("trip_stop_time_offsets", NONZERO_START)),
            (
                79,
                &[1],
                SnapshotError::TripStopCountMismatch {
                    route_id: 0,
                    trip_id: 0,
                    expected: 2,
                    actual: 1,
                },
            ),
            // Trip 0 runs 480 -> 490 and trip 1 runs 500 -> 510.
            (
                99,
                &1_681u16.to_le_bytes(),
                SnapshotError::StopTimeOutOfRange {
                    trip_id: 1,
                    stop_index: 1,
                    value: 1_681,
                },
            ),
            // Arrive at the second stop before leaving the first.
            (
                95,
                &479u16.to_le_bytes(),
                SnapshotError::StopTimesDecreasing {
                    trip_id: 0,
                    stop_index: 1,
                },
            ),
            // Leave the second stop before arriving there.
            (
                103,
                &489u16.to_le_bytes(),
                SnapshotError::StopTimesDecreasing {
                    trip_id: 0,
                    stop_index: 1,
                },
            ),
            // Unlist route 0 from stop 0, which gives stop 1 a repeated entry.
            (40, &[0], SnapshotError::StopRoutesMismatch { stop_id: 0 }),
            (109, &[1], bad_csr("transfer_offsets", NONZERO_START)),
            (121, &[2, 0], out_of_bounds("transfer_to_stop", 0, 2, 2)),
            (124, &[1], bad_csr("stop_names_utf8", NONZERO_START)),
            (
                137,
                &[0xFF],
                SnapshotError::InvalidUtf8 {
                    field: "stop_names_utf8",
                    index: 1,
                },
            ),
            (138, &[1], bad_csr("route_names_utf8", NONZERO_START)),
            (
                146,
                &[0xFF],
                SnapshotError::InvalidUtf8 {
                    field: "route_names_utf8",
                    index: 0,
                },
            ),
        ],
    );

    // The timetable has no total length in its header, so truncation surfaces
    // as an EOF in the last section rather than a length mismatch.
    assert_eq!(
        Timetable::from_bytes(&[&valid[..], &[0]].concat()),
        Err(SnapshotError::LengthMismatch {
            expected: 147,
            actual: 148,
        })
    );
    assert_eq!(
        Timetable::from_bytes(&valid[..146]),
        Err(SnapshotError::UnexpectedEof {
            context: "route_names_utf8",
            needed: 1,
            remaining: 0,
        })
    );

    // Route mode bytes 5..=7 decode as Bus, Tram, and RiverBus.
    for (byte, expected_mode) in [
        (5u8, TransitMode::Bus),
        (6u8, TransitMode::Tram),
        (7u8, TransitMode::RiverBus),
    ] {
        let mut mode_bytes = valid.clone();
        mode_bytes[68] = byte;
        let decoded = Timetable::from_bytes(&mode_bytes)
            .expect("mode bytes 5..=7 must decode to Bus, Tram, and RiverBus");
        assert_eq!(decoded.route_transit_mode(0), expected_mode);
    }
}

fn build_trip(arrivals: Vec<u16>, departures: Vec<u16>) -> Result<Timetable, SnapshotError> {
    let mut b = TimetableBuilder::new();
    let stops = (0..arrivals.len())
        .map(|i| b.add_stop(format!("S{i}")))
        .collect();
    let route = b.add_route("R", TransitMode::Tube, 1, stops);
    b.add_trip(
        route,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        arrivals,
        departures,
    );
    b.build()
}

#[test]
fn stop_times_allow_the_limit_and_skipped_stops() {
    let limit = MAX_STOP_TIME_MINS;
    build_trip(vec![limit; 2], vec![limit; 2]).unwrap();
    build_trip(
        vec![NOT_SERVED, NOT_SERVED, 490],
        vec![480, NOT_SERVED, NOT_SERVED],
    )
    .unwrap();

    // A skipped stop must not hide a decrease across it.
    assert_eq!(
        build_trip(vec![480, NOT_SERVED, 479], vec![480, NOT_SERVED, 479]),
        Err(SnapshotError::StopTimesDecreasing {
            trip_id: 0,
            stop_index: 2,
        })
    );
}

#[test]
fn stop_routes_must_match_route_stops() {
    let mut b = TimetableBuilder::new();
    let a = b.add_stop("A");
    let c = b.add_stop("B");
    let _unserved = b.add_stop("C");
    // Route 0 is a loop, so A appears twice in route_stops but once here.
    b.add_route("Loop", TransitMode::Tube, 1, vec![a, c, a]);
    b.add_route("Line", TransitMode::Tube, 2, vec![a, c]);
    let valid = b.build().unwrap();
    assert_eq!(valid.stop_route_offsets, [0, 2, 4, 4]);
    assert_eq!(valid.stop_routes, [0, 1, 0, 1]);

    let mismatch = |stop_id| SnapshotError::StopRoutesMismatch { stop_id };
    assert_fields_rejected(
        &valid,
        Timetable::validate,
        &[
            // Out of order.
            (|t| t.stop_routes = vec![1, 0, 0, 1], mismatch(0)),
            // Repeated in place of a missing route.
            (|t| t.stop_routes = vec![0, 0, 0, 1], mismatch(0)),
            // Missing from B.
            (
                |t| {
                    t.stop_routes = vec![0, 1, 0];
                    t.stop_route_offsets = vec![0, 2, 3, 3];
                },
                mismatch(1),
            ),
            // Listed at C, where no route calls.
            (
                |t| {
                    t.stop_routes = vec![0, 1, 0, 1, 1];
                    t.stop_route_offsets = vec![0, 2, 4, 5];
                },
                mismatch(2),
            ),
        ],
    );
}

/// Cover checks that bytes cannot trigger because decoding sizes every array
/// from the header, but that guard tables built or edited in memory.
#[test]
fn in_memory_tables_report_exact_length_and_count_errors() {
    assert_fields_rejected(
        &small_walks(),
        WalkTable::validate,
        &[
            (
                |t| t.hex_h3_indices = (0..=MAX_HEXES as u64).collect(),
                bad_count("num_hexes", MAX_HEXES),
            ),
            (
                |t| t.edge_walk_mins.truncate(3),
                bad_length("edge_walk_mins", 4, 3),
            ),
        ],
    );
    assert_fields_rejected(
        &small_rents(),
        RentTable::validate,
        &[
            (
                |t| t.flags = 1,
                SnapshotError::UnsupportedRentFlags { flags: 1 },
            ),
            (
                |t| t.median_rent_gbp.truncate(1),
                bad_length("median_rent_gbp", 2, 1),
            ),
            (
                |t| t.median_rent_1bed_gbp.truncate(1),
                bad_length("median_rent_1bed_gbp", 2, 1),
            ),
            (
                |t| t.median_rent_2bed_gbp.truncate(1),
                bad_length("median_rent_2bed_gbp", 2, 1),
            ),
            (
                |t| t.median_rent_3bed_gbp.truncate(1),
                bad_length("median_rent_3bed_gbp", 2, 1),
            ),
            (
                |t| t.median_price_k_gbp.truncate(1),
                bad_length("median_price_k_gbp", 2, 1),
            ),
            (
                |t| t.price_sales_count.truncate(1),
                bad_length("price_sales_count", 2, 1),
            ),
            (
                |t| t.last_sold_days.truncate(1),
                bad_length("last_sold_days", 2, 1),
            ),
        ],
    );
    assert_fields_rejected(
        &small_delays(),
        DelayTable::validate,
        &[(
            |t| t.delay_quantiles_s.truncate(17),
            bad_length("delay_quantiles_s", 18, 17),
        )],
    );
    assert_fields_rejected(
        &small_timetable(),
        Timetable::validate,
        &[
            (
                |t| t.stop_route_offsets = vec![0; MAX_STOPS + 2],
                bad_count("num_stops", MAX_STOPS),
            ),
            (
                |t| t.route_stop_offsets = vec![0; MAX_ROUTES + 2],
                bad_count("num_routes", MAX_ROUTES),
            ),
            (
                |t| t.route_trip_offsets.truncate(1),
                bad_length("route_trip_offsets", 2, 1),
            ),
            (|t| t.route_mode.clear(), bad_length("route_mode", 1, 0)),
            (
                |t| t.route_line_id.clear(),
                bad_length("route_line_id", 1, 0),
            ),
            (
                |t| t.trip_window_mask.truncate(1),
                bad_length("trip_window_mask", 2, 1),
            ),
            (
                |t| t.trip_delay_profile_id.truncate(1),
                bad_length("trip_delay_profile_id", 2, 1),
            ),
            (
                |t| t.transfer_walk_mins.clear(),
                bad_length("transfer_walk_mins", 1, 0),
            ),
        ],
    );
    let mut bad_departures = small_timetable();
    assert_eq!(
        bad_departures.set_stop_times(&[480, 490, 500, 510], &[480, 490, 500]),
        Err(bad_length("departure_mins", 4, 3))
    );
}
