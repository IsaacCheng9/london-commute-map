//! Synthetic London validation fixtures and scalable benchmark network builder.

use crate::monte_carlo::{Xoshiro256StarStar, splitmix64};
use crate::raptor::QueryMode;
use crate::snapshot::{
    DelayTable, NO_DELAY_PROFILE, RentTable, SnapshotError, Timetable, TimetableParts, TransitMode,
    WINDOW_SATURDAY_LATE, WINDOW_WEEKDAY_AM, WINDOW_WEEKDAY_PM, WalkTable,
};

/// Ergonomic builder for constructing validated [`Timetable`] instances in
/// fixtures and tests.
#[derive(Debug, Default)]
pub struct TimetableBuilder {
    stop_names: Vec<String>,
    routes: Vec<RouteSpec>,
    transfers: Vec<(u16, u16, u8)>,
}

#[derive(Debug)]
struct RouteSpec {
    name: String,
    mode: TransitMode,
    line_id: u16,
    stops: Vec<u16>,
    trips: Vec<TripSpec>,
}

#[derive(Debug)]
struct TripSpec {
    window_mask: u8,
    delay_profile_id: u16,
    arrivals: Vec<u16>,
    departures: Vec<u16>,
}

impl TimetableBuilder {
    /// Creates an empty timetable builder.
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a stop and returns its `u16` stop ID.
    pub fn add_stop(&mut self, name: impl Into<String>) -> u16 {
        let id = self.stop_names.len() as u16;
        self.stop_names.push(name.into());
        id
    }

    /// Adds a directed route and returns its `u16` route ID.
    pub fn add_route(
        &mut self,
        name: impl Into<String>,
        mode: TransitMode,
        line_id: u16,
        stops: Vec<u16>,
    ) -> u16 {
        let id = self.routes.len() as u16;
        self.routes.push(RouteSpec {
            name: name.into(),
            mode,
            line_id,
            stops,
            trips: Vec::new(),
        });
        id
    }

    /// Appends a single trip to `route_id`.
    pub fn add_trip(
        &mut self,
        route_id: u16,
        window_mask: u8,
        delay_profile_id: u16,
        arrivals: Vec<u16>,
        departures: Vec<u16>,
    ) {
        self.routes[usize::from(route_id)].trips.push(TripSpec {
            window_mask,
            delay_profile_id,
            arrivals,
            departures,
        });
    }

    /// Appends evenly spaced trips along `route_id` using cumulative stop offsets
    /// from the trip's initial departure minute.
    pub fn add_regular_trips(
        &mut self,
        route_id: u16,
        window_mask: u8,
        delay_profile_id: u16,
        first_dep: u16,
        last_dep: u16,
        headway_mins: u16,
        stop_offsets_mins: &[u16],
    ) {
        let mut dep = first_dep;
        while dep <= last_dep {
            let times: Vec<u16> = stop_offsets_mins.iter().map(|&o| dep + o).collect();
            self.add_trip(
                route_id,
                window_mask,
                delay_profile_id,
                times.clone(),
                times,
            );
            dep = dep.saturating_add(headway_mins);
        }
    }

    /// Adds a directed footpath transfer edge from `from_stop` to `to_stop`.
    pub fn add_transfer(&mut self, from_stop: u16, to_stop: u16, walk_mins: u8) {
        self.transfers.push((from_stop, to_stop, walk_mins));
    }

    /// Adds bidirectional footpath transfer edges between `a` and `b`.
    pub fn add_bidirectional_transfer(&mut self, a: u16, b: u16, walk_mins: u8) {
        self.add_transfer(a, b, walk_mins);
        self.add_transfer(b, a, walk_mins);
    }

    /// Builds and validates the [`Timetable`].
    pub fn build(self) -> Result<Timetable, SnapshotError> {
        let num_stops = self.stop_names.len();
        let num_routes = self.routes.len();

        // Build stop -> routes incidence list (deduplicated per stop).
        let mut stop_to_routes: Vec<Vec<u16>> = vec![Vec::new(); num_stops];
        for (route_idx, route) in self.routes.iter().enumerate() {
            let route_id = route_idx as u16;
            for &stop_id in &route.stops {
                let list = &mut stop_to_routes[usize::from(stop_id)];
                if !list.contains(&route_id) {
                    list.push(route_id);
                }
            }
        }

        let mut stop_route_offsets = Vec::with_capacity(num_stops + 1);
        let mut stop_routes = Vec::new();
        stop_route_offsets.push(0u32);
        for routes in stop_to_routes {
            stop_routes.extend_from_slice(&routes);
            stop_route_offsets.push(stop_routes.len() as u32);
        }

        // Build route CSRs, trips, and stop times.
        let mut route_stop_offsets = Vec::with_capacity(num_routes + 1);
        let mut route_trip_offsets = Vec::with_capacity(num_routes + 1);
        let mut route_mode = Vec::with_capacity(num_routes);
        let mut route_line_id = Vec::with_capacity(num_routes);
        let mut route_stops = Vec::new();
        let mut trip_stop_time_offsets = Vec::new();
        let mut trip_window_mask = Vec::new();
        let mut trip_delay_profile_id = Vec::new();
        let mut arrival_mins = Vec::new();
        let mut departure_mins = Vec::new();

        route_stop_offsets.push(0u32);
        route_trip_offsets.push(0u32);
        trip_stop_time_offsets.push(0u32);

        let mut route_name_offsets = Vec::with_capacity(num_routes + 1);
        let mut route_names_utf8 = Vec::new();
        route_name_offsets.push(0u32);

        for route in self.routes {
            route_mode.push(route.mode as u8);
            route_line_id.push(route.line_id);
            route_stops.extend_from_slice(&route.stops);
            route_stop_offsets.push(route_stops.len() as u32);

            for trip in route.trips {
                trip_window_mask.push(trip.window_mask);
                trip_delay_profile_id.push(trip.delay_profile_id);
                arrival_mins.extend_from_slice(&trip.arrivals);
                departure_mins.extend_from_slice(&trip.departures);
                trip_stop_time_offsets.push(arrival_mins.len() as u32);
            }
            route_trip_offsets.push(trip_window_mask.len() as u32);

            route_names_utf8.extend_from_slice(route.name.as_bytes());
            route_name_offsets.push(route_names_utf8.len() as u32);
        }

        // Build transfers CSR.
        let mut transfers_by_stop: Vec<Vec<(u16, u8)>> = vec![Vec::new(); num_stops];
        for (from, to, walk) in self.transfers {
            transfers_by_stop[usize::from(from)].push((to, walk));
        }
        let mut transfer_offsets = Vec::with_capacity(num_stops + 1);
        let mut transfer_to_stop = Vec::new();
        let mut transfer_walk_mins = Vec::new();
        transfer_offsets.push(0u32);
        for edges in transfers_by_stop {
            for (to, walk) in edges {
                transfer_to_stop.push(to);
                transfer_walk_mins.push(walk);
            }
            transfer_offsets.push(transfer_to_stop.len() as u32);
        }

        // Build stop names UTF-8 CSR.
        let mut stop_name_offsets = Vec::with_capacity(num_stops + 1);
        let mut stop_names_utf8 = Vec::new();
        stop_name_offsets.push(0u32);
        for name in self.stop_names {
            stop_names_utf8.extend_from_slice(name.as_bytes());
            stop_name_offsets.push(stop_names_utf8.len() as u32);
        }

        Timetable::from_parts(TimetableParts {
            flags: 0,
            stop_route_offsets,
            stop_routes,
            route_stop_offsets,
            route_trip_offsets,
            route_mode,
            route_line_id,
            route_stops,
            trip_stop_time_offsets,
            trip_window_mask,
            trip_delay_profile_id,
            arrival_mins,
            departure_mins,
            transfer_offsets,
            transfer_to_stop,
            transfer_walk_mins,
            stop_name_offsets,
            stop_names_utf8,
            route_name_offsets,
            route_names_utf8,
        })
    }
}

/// Named journey specification in the 10-journey synthetic London validation suite.
#[derive(Debug, Clone)]
pub struct ValidationJourney {
    pub name: &'static str,
    pub origin_stop: u16,
    pub destination_stop: u16,
    pub origin_hex_index: usize,
    pub mode: QueryMode,
    pub time_mins: u16,
    pub window_mask: u8,
    pub sat_late_depart_mins: Option<u16>,
}

/// Derives realistic synthetic 1-bed, 2-bed, and 3-bed monthly rents (rounded
/// to the nearest GBP 10) from an all-property median rent.
const fn bedroom_rents_from_all(all_rent_gbp: u16) -> (u16, u16, u16) {
    let base = all_rent_gbp as u32;
    let rent_1bed = ((base * 78 / 100 + 5) / 10 * 10) as u16;
    let rent_2bed = ((base * 105 / 100 + 5) / 10 * 10) as u16;
    let rent_3bed = ((base * 135 / 100 + 5) / 10 * 10) as u16;
    (rent_1bed, rent_2bed, rent_3bed)
}

/// Complete synthetic London validation snapshot bundle.
#[derive(Debug, Clone)]
pub struct LondonFixture {
    pub timetable: Timetable,
    pub delays: DelayTable,
    pub walks: WalkTable,
    pub rents: RentTable,
    pub journeys: Vec<ValidationJourney>,
}

/// Builds the 10-journey synthetic London/Hertfordshire validation fixture.
pub fn build_london_validation_fixture() -> LondonFixture {
    // Delay profiles:
    // 0: Reliable Tube (Victoria / Jubilee / Central / Northern)
    // 1: Circle / H&C / Piccadilly
    // 2: Elizabeth Line
    // 3: Southeastern HS1
    // 4: GWR Fast (National Rail)
    // 5: Thameslink (National Rail)
    // 6: Great Northern (Hatfield -> King's Cross; high cancellation & delay tail)
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps: vec![30, 80, 120, 150, 420, 480, 750],
        delay_quantiles_s: vec![
            // 0: Reliable Tube
            -30, 0, 30, 45, 60, 90, 120, 180, 300, // 1: Sub-surface / Piccadilly Tube
            -30, 0, 60, 90, 120, 150, 210, 300, 480, // 2: Elizabeth Line
            -30, 0, 60, 90, 120, 180, 240, 360, 600, // 3: Southeastern HS1
            -30, 0, 60, 90, 120, 180, 240, 360, 540, // 4: GWR Fast
            -30, 0, 120, 180, 240, 360, 540, 780, 1200, // 5: Thameslink
            -30, 0, 120, 180, 300, 420, 600, 840, 1320,
            // 6: Great Northern (unreliable commuter rail corridor)
            0, 60, 180, 300, 420, 540, 780, 1080, 1560,
        ],
    };

    let mut b = TimetableBuilder::new();
    let kgx = b.add_stop("King's Cross St. Pancras");
    let hat = b.add_stop("Hatfield");
    let sra = b.add_stop("Stratford");
    let whp = b.add_stop("West Hampstead");
    let cwf = b.add_stop("Canary Wharf");
    let pad = b.add_stop("Paddington");
    let bnk = b.add_stop("Bank");
    let vic = b.add_stop("Victoria");
    let old = b.add_stop("Old Street");
    let sac = b.add_stop("St Albans");
    let rdg = b.add_stop("Reading");
    let gpk = b.add_stop("Green Park");
    let zfd = b.add_stop("Farringdon");
    let lst = b.add_stop("Liverpool Street");
    let mog = b.add_stop("Moorgate");
    let oxc = b.add_stop("Oxford Circus");
    let lsq = b.add_stop("Leicester Square");
    let fpk = b.add_stop("Finsbury Park");
    // Append London Bridge after the original 18 stops so existing stop IDs
    // (such as Paddington = 5 and Leicester Square = 16) do not shift.
    let lbg = b.add_stop("London Bridge");

    // Hub transfers.
    b.add_bidirectional_transfer(mog, lst, 3);
    b.add_bidirectional_transfer(bnk, lst, 6);

    // 1. Great Northern: Hatfield -> Finsbury Park -> King's Cross (AM peak).
    let gn_in = b.add_route(
        "Great Northern",
        TransitMode::NationalRail,
        101,
        vec![hat, fpk, kgx],
    );
    b.add_regular_trips(gn_in, WINDOW_WEEKDAY_AM, 6, 420, 525, 15, &[0, 18, 24]);

    // Great Northern outbound (King's Cross -> Hatfield, PM peak & late night).
    let gn_out = b.add_route(
        "Great Northern",
        TransitMode::NationalRail,
        101,
        vec![kgx, fpk, hat],
    );
    b.add_regular_trips(gn_out, WINDOW_WEEKDAY_PM, 6, 1023, 1143, 15, &[0, 7, 26]);
    b.add_trip(
        gn_out,
        WINDOW_SATURDAY_LATE,
        6,
        vec![1435, 1442, 1465],
        vec![1435, 1442, 1465],
    );
    b.add_trip(
        gn_out,
        WINDOW_SATURDAY_LATE,
        6,
        vec![1465, 1472, 1495],
        vec![1465, 1472, 1495],
    );
    b.add_trip(
        gn_out,
        WINDOW_SATURDAY_LATE,
        6,
        vec![1495, 1502, 1525],
        vec![1495, 1502, 1525],
    );

    // 2. Southeastern HS1: Stratford -> King's Cross (AM/PM) & reverse (PM/Sat Late).
    let hs1_in = b.add_route(
        "Southeastern High Speed",
        TransitMode::NationalRail,
        102,
        vec![sra, kgx],
    );
    b.add_regular_trips(hs1_in, WINDOW_WEEKDAY_AM, 3, 425, 533, 12, &[0, 7]);
    b.add_regular_trips(hs1_in, WINDOW_WEEKDAY_PM, 3, 1024, 1144, 15, &[0, 8]);
    let hs1_out = b.add_route(
        "Southeastern High Speed",
        TransitMode::NationalRail,
        102,
        vec![kgx, sra],
    );
    b.add_regular_trips(hs1_out, WINDOW_WEEKDAY_PM, 3, 1022, 1142, 15, &[0, 8]);
    b.add_regular_trips(hs1_out, WINDOW_SATURDAY_LATE, 3, 1418, 1490, 18, &[0, 7]);

    // 3. Thameslink Southbound: St Albans -> West Hampstead -> King's Cross -> Farringdon -> London Bridge.
    let tl_sb = b.add_route(
        "Thameslink",
        TransitMode::NationalRail,
        103,
        vec![sac, whp, kgx, zfd, lbg],
    );
    b.add_regular_trips(
        tl_sb,
        WINDOW_WEEKDAY_AM,
        5,
        420,
        520,
        10,
        &[0, 12, 21, 25, 30],
    );
    b.add_regular_trips(
        tl_sb,
        WINDOW_WEEKDAY_PM,
        5,
        1022,
        1142,
        12,
        &[0, 13, 22, 26, 31],
    );
    // Thameslink Northbound (PM & Sat Late).
    let tl_nb = b.add_route(
        "Thameslink",
        TransitMode::NationalRail,
        103,
        vec![lbg, zfd, kgx, whp, sac],
    );
    b.add_regular_trips(
        tl_nb,
        WINDOW_WEEKDAY_PM,
        5,
        1020,
        1140,
        12,
        &[0, 5, 10, 19, 32],
    );
    b.add_regular_trips(
        tl_nb,
        WINDOW_SATURDAY_LATE,
        5,
        1409,
        1499,
        15,
        &[0, 5, 9, 18, 30],
    );

    // 4. Elizabeth Line Eastbound & Westbound.
    let eliz_eb = b.add_route(
        "Elizabeth Line",
        TransitMode::Elizabeth,
        104,
        vec![rdg, pad, zfd, lst, cwf],
    );
    b.add_regular_trips(
        eliz_eb,
        WINDOW_WEEKDAY_AM,
        2,
        400,
        528,
        8,
        &[0, 50, 58, 61, 68],
    );
    b.add_regular_trips(
        eliz_eb,
        WINDOW_WEEKDAY_PM,
        2,
        982,
        1122,
        10,
        &[0, 51, 59, 62, 70],
    );
    b.add_regular_trips(
        eliz_eb,
        WINDOW_SATURDAY_LATE,
        2,
        1380,
        1470,
        15,
        &[0, 50, 58, 61, 68],
    );

    let eliz_wb = b.add_route(
        "Elizabeth Line",
        TransitMode::Elizabeth,
        104,
        vec![cwf, lst, zfd, pad, rdg],
    );
    b.add_regular_trips(
        eliz_wb,
        WINDOW_WEEKDAY_AM,
        2,
        420,
        532,
        8,
        &[0, 7, 10, 18, 68],
    );
    b.add_regular_trips(
        eliz_wb,
        WINDOW_WEEKDAY_PM,
        2,
        1021,
        1141,
        10,
        &[0, 8, 11, 19, 70],
    );
    b.add_regular_trips(
        eliz_wb,
        WINDOW_SATURDAY_LATE,
        2,
        1415,
        1505,
        15,
        &[0, 7, 10, 18, 68],
    );

    // 5. GWR Fast: Reading -> Paddington (AM) & reverse (PM + Sat Late).
    let gwr_eb = b.add_route("GWR Fast", TransitMode::NationalRail, 105, vec![rdg, pad]);
    b.add_regular_trips(gwr_eb, WINDOW_WEEKDAY_AM, 4, 420, 515, 15, &[0, 24]);
    let gwr_wb = b.add_route("GWR Fast", TransitMode::NationalRail, 105, vec![pad, rdg]);
    b.add_regular_trips(gwr_wb, WINDOW_WEEKDAY_PM, 4, 1025, 1145, 15, &[0, 26]);
    b.add_regular_trips(gwr_wb, WINDOW_SATURDAY_LATE, 4, 1420, 1510, 30, &[0, 25]);

    // 6. Victoria Line Northbound & Southbound (AM + PM + Night Tube).
    let vic_nb = b.add_route(
        "Victoria Line",
        TransitMode::Tube,
        106,
        vec![vic, gpk, oxc, kgx, fpk],
    );
    b.add_regular_trips(
        vic_nb,
        WINDOW_WEEKDAY_AM,
        0,
        420,
        537,
        3,
        &[0, 2, 5, 10, 15],
    );
    b.add_regular_trips(
        vic_nb,
        WINDOW_WEEKDAY_PM,
        0,
        1020,
        1140,
        4,
        &[0, 2, 6, 11, 16],
    );
    b.add_regular_trips(
        vic_nb,
        WINDOW_SATURDAY_LATE,
        0,
        1412,
        1502,
        10,
        &[0, 2, 5, 10, 15],
    );

    let vic_sb = b.add_route(
        "Victoria Line",
        TransitMode::Tube,
        106,
        vec![fpk, kgx, oxc, gpk, vic],
    );
    b.add_regular_trips(
        vic_sb,
        WINDOW_WEEKDAY_AM,
        0,
        420,
        537,
        3,
        &[0, 5, 10, 13, 15],
    );
    b.add_regular_trips(
        vic_sb,
        WINDOW_WEEKDAY_PM,
        0,
        1021,
        1141,
        4,
        &[0, 5, 11, 14, 16],
    );
    b.add_regular_trips(
        vic_sb,
        WINDOW_SATURDAY_LATE,
        0,
        1412,
        1502,
        10,
        &[0, 5, 10, 13, 15],
    );

    // 7. Jubilee Line Eastbound & Westbound (AM + PM + Night Tube).
    let jub_eb = b.add_route(
        "Jubilee Line",
        TransitMode::Tube,
        107,
        vec![whp, gpk, cwf, sra],
    );
    b.add_regular_trips(jub_eb, WINDOW_WEEKDAY_AM, 0, 420, 537, 3, &[0, 11, 24, 33]);
    b.add_regular_trips(
        jub_eb,
        WINDOW_WEEKDAY_PM,
        0,
        1012,
        1140,
        4,
        &[0, 12, 25, 35],
    );
    b.add_regular_trips(
        jub_eb,
        WINDOW_SATURDAY_LATE,
        0,
        1410,
        1500,
        10,
        &[0, 11, 24, 33],
    );

    let jub_wb = b.add_route(
        "Jubilee Line",
        TransitMode::Tube,
        107,
        vec![sra, cwf, gpk, whp],
    );
    b.add_regular_trips(jub_wb, WINDOW_WEEKDAY_AM, 0, 420, 537, 3, &[0, 9, 22, 33]);
    b.add_regular_trips(
        jub_wb,
        WINDOW_WEEKDAY_PM,
        0,
        1020,
        1140,
        4,
        &[0, 10, 23, 35],
    );
    b.add_regular_trips(
        jub_wb,
        WINDOW_SATURDAY_LATE,
        0,
        1410,
        1500,
        10,
        &[0, 9, 22, 33],
    );

    // 8. Central Line Eastbound & Westbound (AM + PM + Night Tube).
    let cen_eb = b.add_route(
        "Central Line",
        TransitMode::Tube,
        108,
        vec![oxc, bnk, lst, sra],
    );
    b.add_regular_trips(cen_eb, WINDOW_WEEKDAY_AM, 0, 420, 537, 3, &[0, 9, 11, 20]);
    b.add_regular_trips(
        cen_eb,
        WINDOW_WEEKDAY_PM,
        0,
        1020,
        1140,
        4,
        &[0, 10, 12, 21],
    );
    b.add_regular_trips(
        cen_eb,
        WINDOW_SATURDAY_LATE,
        0,
        1410,
        1500,
        10,
        &[0, 9, 11, 20],
    );

    let cen_wb = b.add_route(
        "Central Line",
        TransitMode::Tube,
        108,
        vec![sra, lst, bnk, oxc],
    );
    b.add_regular_trips(cen_wb, WINDOW_WEEKDAY_AM, 0, 420, 537, 3, &[0, 9, 11, 20]);
    b.add_regular_trips(cen_wb, WINDOW_WEEKDAY_PM, 0, 1021, 1141, 4, &[0, 9, 12, 21]);
    b.add_regular_trips(
        cen_wb,
        WINDOW_SATURDAY_LATE,
        0,
        1410,
        1500,
        10,
        &[0, 9, 11, 20],
    );

    // 9. Northern Line (Bank branch) Southbound & Northbound (AM + PM + Night Tube).
    let nor_sb = b.add_route(
        "Northern Line",
        TransitMode::Tube,
        109,
        vec![kgx, old, mog, bnk, lbg],
    );
    b.add_regular_trips(nor_sb, WINDOW_WEEKDAY_AM, 0, 420, 537, 3, &[0, 4, 6, 8, 10]);
    b.add_regular_trips(
        nor_sb,
        WINDOW_WEEKDAY_PM,
        0,
        1020,
        1140,
        4,
        &[0, 4, 7, 9, 11],
    );
    b.add_regular_trips(
        nor_sb,
        WINDOW_SATURDAY_LATE,
        0,
        1410,
        1500,
        10,
        &[0, 4, 6, 8, 10],
    );

    let nor_nb = b.add_route(
        "Northern Line",
        TransitMode::Tube,
        109,
        vec![lbg, bnk, mog, old, kgx],
    );
    b.add_regular_trips(nor_nb, WINDOW_WEEKDAY_AM, 0, 418, 535, 3, &[0, 2, 4, 6, 10]);
    b.add_regular_trips(
        nor_nb,
        WINDOW_WEEKDAY_PM,
        0,
        1020,
        1140,
        4,
        &[0, 2, 5, 7, 11],
    );
    b.add_regular_trips(
        nor_nb,
        WINDOW_SATURDAY_LATE,
        0,
        1408,
        1498,
        10,
        &[0, 2, 4, 6, 10],
    );

    // 10. Circle & H&C Line Eastbound & Westbound.
    let cir_eb = b.add_route(
        "Circle & H&C Line",
        TransitMode::Tube,
        110,
        vec![pad, kgx, zfd, mog, lst],
    );
    b.add_regular_trips(
        cir_eb,
        WINDOW_WEEKDAY_AM,
        1,
        420,
        535,
        5,
        &[0, 10, 14, 17, 19],
    );
    b.add_regular_trips(
        cir_eb,
        WINDOW_WEEKDAY_PM,
        1,
        1020,
        1140,
        6,
        &[0, 11, 15, 18, 20],
    );
    let cir_wb = b.add_route(
        "Circle & H&C Line",
        TransitMode::Tube,
        110,
        vec![lst, mog, zfd, kgx, pad],
    );
    b.add_regular_trips(cir_wb, WINDOW_WEEKDAY_AM, 1, 420, 535, 5, &[0, 2, 5, 9, 19]);
    b.add_regular_trips(
        cir_wb,
        WINDOW_WEEKDAY_PM,
        1,
        1022,
        1142,
        6,
        &[0, 2, 6, 10, 20],
    );

    // 11. Piccadilly Line (Leicester Square <-> Finsbury Park).
    let pic_nb = b.add_route(
        "Piccadilly Line",
        TransitMode::Tube,
        111,
        vec![lsq, kgx, fpk],
    );
    b.add_regular_trips(pic_nb, WINDOW_WEEKDAY_AM, 1, 420, 536, 4, &[0, 8, 14]);
    b.add_regular_trips(pic_nb, WINDOW_WEEKDAY_PM, 1, 1020, 1140, 5, &[0, 9, 15]);
    b.add_regular_trips(pic_nb, WINDOW_SATURDAY_LATE, 1, 1416, 1506, 10, &[0, 8, 14]);
    let pic_sb = b.add_route(
        "Piccadilly Line",
        TransitMode::Tube,
        111,
        vec![fpk, kgx, lsq],
    );
    b.add_regular_trips(pic_sb, WINDOW_WEEKDAY_PM, 1, 1021, 1141, 5, &[0, 6, 15]);

    let timetable = b.build().expect("validation timetable must be valid");
    timetable
        .validate_against_delays(&delays)
        .expect("validation timetable delay profiles must be valid");

    let num_stations = timetable.num_stops();
    // Keep each station's resolution-9 cell and synthetic housing values together.
    let cells = [
        (0x0891_94ad_1683_ffff, vic, 2850, 920),
        (0x0891_94ad_229b_ffff, cwf, 2500, 610),
        (0x0891_94ad_3047_ffff, bnk, 2750, 790),
        (0x0891_94ad_3053_ffff, mog, 2550, 750),
        (0x0891_94ad_306f_ffff, lbg, 2650, 770),
        (0x0891_94ad_30c7_ffff, lst, 2600, 760),
        (0x0891_94ad_329b_ffff, zfd, 2650, 780),
        (0x0891_94ad_36af_ffff, old, 2400, 670),
        (0x0891_94e6_99c3_ffff, sra, 2050, 520),
        (0x0891_95d2_b1c3_ffff, rdg, 1500, 430),
        (0x0891_95da_3527_ffff, sac, 1650, 560),
        (0x0891_95da_493b_ffff, gpk, 3100, 1150),
        (0x0891_95da_49b3_ffff, lsq, 3000, 1020),
        (0x0891_95da_49c7_ffff, oxc, 2950, 990),
        (0x0891_95da_4bd7_ffff, pad, 2600, 820),
        (0x0891_95da_4d8f_ffff, kgx, 2450, 720),
        (0x0891_95da_4e57_ffff, whp, 2300, 680),
        (0x0891_95da_6807_ffff, fpk, 2100, 590),
        (0x0891_95db_0973_ffff, hat, 1450, 410),
    ];
    let mut station_hex = vec![0; num_stations];
    let mut hex_h3_indices = Vec::with_capacity(num_stations);
    let mut median_rent_gbp = Vec::with_capacity(num_stations);
    let mut median_rent_1bed_gbp = Vec::with_capacity(num_stations);
    let mut median_rent_2bed_gbp = Vec::with_capacity(num_stations);
    let mut median_rent_3bed_gbp = Vec::with_capacity(num_stations);
    let mut median_price_k_gbp = Vec::with_capacity(num_stations);
    let mut price_sales_count = Vec::with_capacity(num_stations);
    let mut last_sold_days = Vec::with_capacity(num_stations);
    for (index, (h3, station, rent, price)) in cells.into_iter().enumerate() {
        let (rent_1bed, rent_2bed, rent_3bed) = bedroom_rents_from_all(rent);
        station_hex[usize::from(station)] = index;
        hex_h3_indices.push(h3);
        median_rent_gbp.push(rent);
        median_rent_1bed_gbp.push(rent_1bed);
        median_rent_2bed_gbp.push(rent_2bed);
        median_rent_3bed_gbp.push(rent_3bed);
        median_price_k_gbp.push(price);
        price_sales_count.push(12 + index as u16);
        last_sold_days.push(20_000 + (index as u16) * 15);
    }
    let hex = |station: u16| station_hex[usize::from(station)];

    let mut station_edge_offsets = vec![0];
    let mut edge_hex_ids = Vec::with_capacity(num_stations + 2);
    let mut edge_walk_mins = Vec::with_capacity(num_stations + 2);
    for station in 0..num_stations as u16 {
        let mut edges = vec![(hex(station), 5)];
        if station == lst {
            edges.push((hex(mog), 8));
        } else if station == mog {
            edges.push((hex(lst), 8));
        }
        edges.sort_unstable();
        for (id, mins) in edges {
            edge_hex_ids.push(id as u16);
            edge_walk_mins.push(mins);
        }
        station_edge_offsets.push(edge_hex_ids.len() as u32);
    }

    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: hex_h3_indices.clone(),
        station_edge_offsets,
        edge_hex_ids,
        edge_walk_mins,
    };
    walks
        .validate()
        .expect("validation walk table must be valid");

    let rents = RentTable {
        flags: 0,
        hex_h3_indices,
        median_rent_gbp,
        median_rent_1bed_gbp,
        median_rent_2bed_gbp,
        median_rent_3bed_gbp,
        median_price_k_gbp,
        price_sales_count,
        last_sold_days,
    };
    rents
        .validate()
        .expect("validation rent table must be valid");

    let journeys = vec![
        ValidationJourney {
            name: "Hatfield -> King's Cross",
            origin_stop: hat,
            destination_stop: kgx,
            origin_hex_index: hex(hat),
            mode: QueryMode::ArriveBy,
            time_mins: 540, // 09:00
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410), // Return KGX -> Hatfield at 23:30
        },
        ValidationJourney {
            name: "Stratford -> King's Cross",
            origin_stop: sra,
            destination_stop: kgx,
            origin_hex_index: hex(sra),
            mode: QueryMode::ArriveBy,
            time_mins: 540,
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410),
        },
        ValidationJourney {
            name: "West Hampstead -> King's Cross",
            origin_stop: whp,
            destination_stop: kgx,
            origin_hex_index: hex(whp),
            mode: QueryMode::ArriveBy,
            time_mins: 540,
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410),
        },
        ValidationJourney {
            name: "Canary Wharf -> King's Cross",
            origin_stop: cwf,
            destination_stop: kgx,
            origin_hex_index: hex(cwf),
            mode: QueryMode::ArriveBy,
            time_mins: 540,
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410),
        },
        ValidationJourney {
            name: "Paddington -> Bank",
            origin_stop: pad,
            destination_stop: bnk,
            origin_hex_index: hex(pad),
            mode: QueryMode::ArriveBy,
            time_mins: 540,
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410),
        },
        ValidationJourney {
            name: "Victoria -> Canary Wharf",
            origin_stop: vic,
            destination_stop: cwf,
            origin_hex_index: hex(vic),
            mode: QueryMode::ArriveBy,
            time_mins: 540,
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410),
        },
        ValidationJourney {
            name: "Old Street -> Paddington",
            origin_stop: old,
            destination_stop: pad,
            origin_hex_index: hex(old),
            mode: QueryMode::ArriveBy,
            time_mins: 540,
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410),
        },
        ValidationJourney {
            name: "St Albans -> King's Cross",
            origin_stop: sac,
            destination_stop: kgx,
            origin_hex_index: hex(sac),
            mode: QueryMode::ArriveBy,
            time_mins: 540,
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410),
        },
        ValidationJourney {
            name: "Reading -> Paddington",
            origin_stop: rdg,
            destination_stop: pad,
            origin_hex_index: hex(rdg),
            mode: QueryMode::ArriveBy,
            time_mins: 540,
            window_mask: WINDOW_WEEKDAY_AM,
            sat_late_depart_mins: Some(1410),
        },
        ValidationJourney {
            name: "Leicester Square -> Hatfield (Sat 23:30)",
            origin_stop: lsq,
            destination_stop: hat,
            origin_hex_index: hex(hat),
            mode: QueryMode::DepartAfter,
            time_mins: 1410, // Saturday 23:30 -> arrives 24:25 (00:25)
            window_mask: WINDOW_SATURDAY_LATE,
            sat_late_depart_mins: Some(1410),
        },
    ];

    LondonFixture {
        timetable,
        delays,
        walks,
        rents,
        journeys,
    }
}

/// Scalable synthetic Greater London benchmark snapshot bundle.
#[derive(Debug, Clone)]
pub struct BenchmarkFixture {
    pub timetable: Timetable,
    pub delays: DelayTable,
    pub walks: WalkTable,
    pub rents: RentTable,
    pub central_hub_stop: u16,
    pub secondary_hub_stop: u16,
}

/// Builds a synthetic Greater London network for latency and snapshot-size
/// benchmarking (default: 800 stations, 15,000 H3 hexes).
pub fn build_benchmark_fixture(
    num_stations: usize,
    num_hexes: usize,
    seed: u64,
) -> BenchmarkFixture {
    assert!(num_stations >= 16, "num_stations must be at least 16");
    assert!(num_hexes >= 16, "num_hexes must be at least 16");

    let mut rng = Xoshiro256StarStar::seed_from_u64(splitmix64(seed));

    // 24 realistic delay profiles across Tube, Elizabeth, Overground, DLR, and National Rail.
    let num_profiles = 24usize;
    let mut p_cancel_bps = Vec::with_capacity(num_profiles);
    let mut delay_quantiles_s = Vec::with_capacity(num_profiles * 9);
    for p in 0..num_profiles {
        let tier = p % 6;
        let (cancel, base_q): (u16, [i16; 9]) = match tier {
            0 => (30, [-30, 0, 30, 45, 60, 90, 120, 180, 300]),
            1 => (70, [-30, 0, 60, 90, 120, 150, 210, 300, 480]),
            2 => (120, [-30, 0, 60, 90, 120, 180, 270, 390, 600]),
            3 => (220, [-30, 0, 90, 150, 210, 300, 420, 600, 900]),
            4 => (420, [-30, 0, 120, 180, 270, 390, 540, 780, 1200]),
            _ => (650, [0, 60, 180, 270, 390, 510, 720, 1020, 1500]),
        };
        p_cancel_bps.push(cancel);
        delay_quantiles_s.extend_from_slice(&base_q);
    }
    let delays = DelayTable {
        flags: 0,
        p_cancel_bps,
        delay_quantiles_s,
    };

    let mut builder = TimetableBuilder::new();
    for s in 0..num_stations {
        builder.add_stop(format!("Station {s:03}"));
    }

    let num_hubs = (num_stations / 10).clamp(8, 80);
    let num_corridors = (num_stations / 12).clamp(10, 64);

    // Build bidirectional corridors linking suburban spokes through central hubs.
    for c in 0..num_corridors {
        let mode = match c % 5 {
            0 | 1 => TransitMode::Tube,
            2 => TransitMode::NationalRail,
            3 => TransitMode::Overground,
            _ => {
                if c % 10 == 4 {
                    TransitMode::Elizabeth
                } else {
                    TransitMode::Dlr
                }
            }
        };
        let stops_per_corridor = 12 + (c % 7);
        let mut stops = Vec::with_capacity(stops_per_corridor);

        // Pick 3 central hubs and fill the remaining slots with suburban stations.
        let h0 = (c * 3) % num_hubs;
        let h1 = (c * 3 + 1) % num_hubs;
        let h2 = (c * 3 + 2) % num_hubs;

        let suburban_pool = num_stations - num_hubs;
        let mid = stops_per_corridor / 2;
        for pos in 0..stops_per_corridor {
            let sid = if pos == mid.saturating_sub(1) {
                h0
            } else if pos == mid {
                h1
            } else if pos == (mid + 1).min(stops_per_corridor - 1) {
                h2
            } else {
                num_hubs + ((c * 13 + pos * 7) % suburban_pool)
            };
            if !stops.contains(&(sid as u16)) {
                stops.push(sid as u16);
            }
        }
        if stops.len() < 4 {
            continue;
        }

        let leg_mins: u16 = match mode {
            TransitMode::Tube | TransitMode::Dlr => 2,
            TransitMode::Overground
            | TransitMode::Elizabeth
            | TransitMode::Bus
            | TransitMode::Tram => 3,
            TransitMode::NationalRail | TransitMode::RiverBus => 4,
        };
        let offsets: Vec<u16> = (0..stops.len()).map(|i| (i as u16) * leg_mins).collect();
        let headway: u16 = match mode {
            TransitMode::Tube | TransitMode::Dlr => 5,
            TransitMode::Elizabeth => 6,
            TransitMode::Bus | TransitMode::Tram => 8,
            TransitMode::Overground => 10,
            TransitMode::NationalRail | TransitMode::RiverBus => 12,
        };
        let profile_id = match mode {
            TransitMode::Tube => (c % 2) as u16,
            TransitMode::Dlr => 0,
            TransitMode::Elizabeth => 2,
            TransitMode::Overground
            | TransitMode::Bus
            | TransitMode::Tram
            | TransitMode::RiverBus => 3,
            TransitMode::NationalRail => (4 + (c % 2)) as u16,
        };
        let line_id = (c + 1) as u16;

        let fwd_id = builder.add_route(
            format!("Line {line_id:02} Inbound"),
            mode,
            line_id,
            stops.clone(),
        );
        builder.add_regular_trips(
            fwd_id,
            WINDOW_WEEKDAY_AM,
            profile_id,
            420,
            530,
            headway,
            &offsets,
        );

        let mut rev_stops = stops;
        rev_stops.reverse();
        let rev_id = builder.add_route(
            format!("Line {line_id:02} Outbound"),
            mode,
            line_id,
            rev_stops,
        );
        builder.add_regular_trips(
            rev_id,
            WINDOW_WEEKDAY_AM,
            profile_id,
            420,
            530,
            headway,
            &offsets,
        );
    }

    // Add an orbital ring route touching all central hubs so the graph is strongly connected.
    let hub_ring: Vec<u16> = (0..num_hubs.min(24)).map(|h| h as u16).collect();
    let ring_offsets: Vec<u16> = (0..hub_ring.len()).map(|i| (i as u16) * 2).collect();
    let ring_id = builder.add_route("Central Ring", TransitMode::Tube, 999, hub_ring);
    builder.add_regular_trips(
        ring_id,
        WINDOW_WEEKDAY_AM,
        NO_DELAY_PROFILE,
        420,
        530,
        5,
        &ring_offsets,
    );

    // Add interchange footpaths across hubs and nearby suburban pairs.
    for h in 0..num_hubs {
        let next = (h + 1) % num_hubs;
        let skip = (h + 5) % num_hubs;
        builder.add_bidirectional_transfer(h as u16, next as u16, 4);
        if skip != h && skip != next {
            builder.add_bidirectional_transfer(h as u16, skip as u16, 6);
        }
    }

    let timetable = builder.build().expect("benchmark timetable must be valid");
    timetable
        .validate_against_delays(&delays)
        .expect("benchmark delay profiles must be valid");

    // Generate `num_hexes` strictly ascending synthetic H3 Res-9 indices,
    // attaching each hex to 2-3 nearby stations with walk times 2..=20 mins.
    let hex_h3_indices: Vec<u64> = (0..num_hexes)
        .map(|h| 0x8919_4ad0_0000_0000u64 + (h as u64) * 0x100)
        .collect();

    let mut station_edges: Vec<Vec<(u16, u8)>> = vec![Vec::new(); num_stations];
    for hex_id in 0..num_hexes {
        let primary = (hex_id * num_stations) / num_hexes;
        let w1 = 2 + (rng.next_bounded_u16(9) as u8);
        station_edges[primary].push((hex_id as u16, w1));

        let secondary = (primary + 1 + usize::from(rng.next_bounded_u16(3))) % num_stations;
        let w2 = (w1 + 3 + (rng.next_bounded_u16(6) as u8)).min(20);
        if secondary != primary {
            station_edges[secondary].push((hex_id as u16, w2));
        }

        if hex_id % 2 == 0 {
            let tertiary = (primary + 7) % num_stations;
            let w3 = (w2 + 2).min(20);
            if tertiary != primary && tertiary != secondary {
                station_edges[tertiary].push((hex_id as u16, w3));
            }
        }
    }

    let mut station_edge_offsets = Vec::with_capacity(num_stations + 1);
    let mut edge_hex_ids = Vec::new();
    let mut edge_walk_mins = Vec::new();
    station_edge_offsets.push(0u32);
    for edges in station_edges {
        for (hex_id, walk) in edges {
            edge_hex_ids.push(hex_id);
            edge_walk_mins.push(walk);
        }
        station_edge_offsets.push(edge_hex_ids.len() as u32);
    }

    let walks = WalkTable {
        flags: 0,
        hex_h3_indices: hex_h3_indices.clone(),
        station_edge_offsets,
        edge_hex_ids,
        edge_walk_mins,
    };
    walks.validate().expect("benchmark walks must be valid");

    let mut median_rent_gbp = Vec::with_capacity(num_hexes);
    let mut median_rent_1bed_gbp = Vec::with_capacity(num_hexes);
    let mut median_rent_2bed_gbp = Vec::with_capacity(num_hexes);
    let mut median_rent_3bed_gbp = Vec::with_capacity(num_hexes);
    let mut median_price_k_gbp = Vec::with_capacity(num_hexes);
    let mut price_sales_count = Vec::with_capacity(num_hexes);
    let mut last_sold_days = Vec::with_capacity(num_hexes);
    for _ in 0..num_hexes {
        let rent = 1400 + rng.next_bounded_u16(1800);
        let (rent_1bed, rent_2bed, rent_3bed) = bedroom_rents_from_all(rent);
        let price_k = 380 + rng.next_bounded_u16(750);
        let sales_count = 1 + rng.next_bounded_u16(40);
        let sold_days = 19_500 + rng.next_bounded_u16(1_000);
        median_rent_gbp.push(rent);
        median_rent_1bed_gbp.push(rent_1bed);
        median_rent_2bed_gbp.push(rent_2bed);
        median_rent_3bed_gbp.push(rent_3bed);
        median_price_k_gbp.push(price_k);
        price_sales_count.push(sales_count);
        last_sold_days.push(sold_days);
    }
    let rents = RentTable {
        flags: 0,
        hex_h3_indices,
        median_rent_gbp,
        median_rent_1bed_gbp,
        median_rent_2bed_gbp,
        median_rent_3bed_gbp,
        median_price_k_gbp,
        price_sales_count,
        last_sold_days,
    };
    rents.validate().expect("benchmark rents must be valid");

    BenchmarkFixture {
        timetable,
        delays,
        walks,
        rents,
        central_hub_stop: 0,
        secondary_hub_stop: (num_hubs / 2) as u16,
    }
}
