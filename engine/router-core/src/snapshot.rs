//! Canonical little-endian binary snapshot decoders and encoders.
//!
//! All four snapshot formats (`h3_walks.bin`, `rents.bin`, `timetable.bin`, and
//! `delays.bin`) use strict, bounds-checked, zero-`unsafe` parsing with exact
//! byte-length verification.

use std::fmt;

/// Magic header for `h3_walks.bin`.
pub const MAGIC_WALKS: [u8; 4] = *b"LCMW";
/// Magic header for `rents.bin`.
pub const MAGIC_RENTS: [u8; 4] = *b"LCMR";
/// Magic header for `timetable.bin`.
pub const MAGIC_TIMETABLE: [u8; 4] = *b"LCMT";
/// Magic header for `delays.bin`.
pub const MAGIC_DELAYS: [u8; 4] = *b"LCMD";

/// Current canonical binary snapshot format version for walks, delays, and timetables.
pub const SNAPSHOT_VERSION: u16 = 1;
/// Legacy `rents.bin` (`LCMR`) format version without bedroom rent bands.
pub const RENTS_VERSION_V1: u16 = 1;
/// Legacy `rents.bin` (`LCMR`) format version with bedroom rent bands but without sold-price sample metadata.
pub const RENTS_VERSION_V2: u16 = 2;
/// Current canonical `rents.bin` (`LCMR`) format version with bedroom rent bands and sold-price sample metadata.
pub const RENTS_VERSION_V3: u16 = 3;

/// Maximum number of H3 hexes supported by `u16` hex indexing.
pub const MAX_HEXES: usize = 65_535;
/// Maximum number of stops supported by `u16` stop indexing (reserving `u16::MAX`).
pub const MAX_STOPS: usize = 65_535;
/// Maximum number of routes supported by `u16` route indexing (reserving `u16::MAX`).
pub const MAX_ROUTES: usize = 65_535;
/// Maximum walk time in minutes allowed for H3 station walk edges.
pub const MAX_WALK_MINS: u8 = 45;
/// Maximum cancellation probability in basis points (100.00%).
pub const MAX_CANCEL_BPS: u16 = 10_000;
/// Number of delay quantiles stored per delay profile.
pub const DELAY_QUANTILE_COUNT: usize = 9;
/// Latest stop time in minutes since midnight (04:00 the next day).
pub const MAX_STOP_TIME_MINS: u16 = 28 * 60;
/// Sentinel indicating a stop time is not served.
pub const NOT_SERVED: u16 = u16::MAX;
/// Sentinel indicating a trip has no delay profile (deterministic).
pub const NO_DELAY_PROFILE: u16 = u16::MAX;
/// Bitmask flag for Weekday AM peak service window.
pub const WINDOW_WEEKDAY_AM: u8 = 1 << 0;
/// Bitmask flag for Saturday Late night service window.
pub const WINDOW_SATURDAY_LATE: u8 = 1 << 1;
/// Bitmask flag for Weekday PM peak service window.
pub const WINDOW_WEEKDAY_PM: u8 = 1 << 2;
/// Bitmask flag for Saturday afternoon service window.
pub const WINDOW_SATURDAY_AFTERNOON: u8 = 1 << 3;

/// Transit mode encoded in `timetable.bin`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[repr(u8)]
pub enum TransitMode {
    Tube = 0,
    Elizabeth = 1,
    Overground = 2,
    Dlr = 3,
    NationalRail = 4,
    Bus = 5,
    Tram = 6,
    RiverBus = 7,
}

impl TransitMode {
    /// Converts a raw `u8` mode byte into a `TransitMode`.
    pub fn from_u8(value: u8) -> Result<Self, SnapshotError> {
        match value {
            0 => Ok(Self::Tube),
            1 => Ok(Self::Elizabeth),
            2 => Ok(Self::Overground),
            3 => Ok(Self::Dlr),
            4 => Ok(Self::NationalRail),
            5 => Ok(Self::Bus),
            6 => Ok(Self::Tram),
            7 => Ok(Self::RiverBus),
            other => Err(SnapshotError::InvalidRouteMode { mode: other }),
        }
    }

    /// Returns a human-readable display name for this mode.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tube => "Tube",
            Self::Elizabeth => "Elizabeth",
            Self::Overground => "Overground",
            Self::Dlr => "DLR",
            Self::NationalRail => "National Rail",
            Self::Bus => "Bus",
            Self::Tram => "Tram",
            Self::RiverBus => "River Bus",
        }
    }
}

impl fmt::Display for TransitMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Errors returned while decoding, validating, or encoding binary snapshots.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotError {
    UnexpectedEof {
        context: &'static str,
        needed: usize,
        remaining: usize,
    },
    InvalidMagic {
        expected: [u8; 4],
        actual: [u8; 4],
    },
    UnsupportedVersion {
        expected: u16,
        actual: u16,
    },
    UnsupportedWalkFlags {
        flags: u16,
    },
    UnsupportedRentFlags {
        flags: u16,
    },
    WalkEdgesNotStrictlyAscending {
        station_id: usize,
    },
    LengthMismatch {
        expected: usize,
        actual: usize,
    },
    CountOutOfRange {
        field: &'static str,
        value: usize,
        max: usize,
    },
    ArithmeticOverflow {
        context: &'static str,
    },
    HexIndicesNotStrictlyAscending {
        index: usize,
    },
    InvalidCsrOffsets {
        field: &'static str,
        detail: &'static str,
    },
    IndexOutOfBounds {
        field: &'static str,
        index: usize,
        value: usize,
        limit: usize,
    },
    WalkMinsOutOfRange {
        edge_index: usize,
        value: u8,
    },
    InvalidRouteMode {
        mode: u8,
    },
    TripStopCountMismatch {
        route_id: usize,
        trip_id: usize,
        expected: usize,
        actual: usize,
    },
    StopTimeOutOfRange {
        trip_id: usize,
        stop_index: usize,
        value: u16,
    },
    StopTimesDecreasing {
        trip_id: usize,
        stop_index: usize,
    },
    StopRoutesMismatch {
        stop_id: usize,
    },
    InvalidUtf8 {
        field: &'static str,
        index: usize,
    },
    CancelBpsOutOfRange {
        profile_id: usize,
        value: u16,
    },
    DelayQuantilesNotMonotonic {
        profile_id: usize,
        quantile_index: usize,
    },
    InvalidArrayLength {
        field: &'static str,
        expected: usize,
        actual: usize,
    },
    DelayProfileOutOfBounds {
        trip_id: usize,
        profile_id: u16,
        num_profiles: usize,
    },
    StationCountMismatch {
        walks_stations: usize,
        timetable_stops: usize,
    },
}

impl fmt::Display for SnapshotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnexpectedEof {
                context,
                needed,
                remaining,
            } => write!(
                f,
                "unexpected EOF while reading {context}: needed {needed} bytes, {remaining} remaining"
            ),
            Self::InvalidMagic { expected, actual } => write!(
                f,
                "invalid magic bytes: expected {expected:?}, got {actual:?}"
            ),
            Self::UnsupportedVersion { expected, actual } => write!(
                f,
                "unsupported snapshot version: expected {expected}, got {actual}"
            ),
            Self::UnsupportedWalkFlags { flags } => write!(f, "unsupported v1 walk flags: {flags}"),
            Self::UnsupportedRentFlags { flags } => write!(f, "unsupported rent flags: {flags}"),
            Self::WalkEdgesNotStrictlyAscending { station_id } => {
                write!(
                    f,
                    "edge_hex_ids not strictly ascending at station {station_id}"
                )
            }
            Self::LengthMismatch { expected, actual } => write!(
                f,
                "snapshot byte length mismatch: expected {expected}, got {actual}"
            ),
            Self::CountOutOfRange { field, value, max } => {
                write!(f, "count {field} out of range: {value} > {max}")
            }
            Self::ArithmeticOverflow { context } => {
                write!(f, "arithmetic overflow while validating {context}")
            }
            Self::HexIndicesNotStrictlyAscending { index } => {
                write!(f, "hex_h3_indices not strictly ascending at index {index}")
            }
            Self::InvalidCsrOffsets { field, detail } => {
                write!(f, "invalid CSR offsets in {field}: {detail}")
            }
            Self::IndexOutOfBounds {
                field,
                index,
                value,
                limit,
            } => write!(
                f,
                "{field}[{index}] = {value} is out of bounds (limit {limit})"
            ),
            Self::WalkMinsOutOfRange { edge_index, value } => write!(
                f,
                "edge_walk_mins[{edge_index}] = {value} exceeds maximum {MAX_WALK_MINS}"
            ),
            Self::InvalidRouteMode { mode } => write!(f, "invalid route_mode value {mode}"),
            Self::TripStopCountMismatch {
                route_id,
                trip_id,
                expected,
                actual,
            } => write!(
                f,
                "route {route_id} trip {trip_id} has {actual} stop times, expected {expected}"
            ),
            Self::StopTimeOutOfRange {
                trip_id,
                stop_index,
                value,
            } => write!(
                f,
                "trip {trip_id} has time {value} at stop index {stop_index}, maximum {MAX_STOP_TIME_MINS}"
            ),
            Self::StopTimesDecreasing {
                trip_id,
                stop_index,
            } => write!(
                f,
                "trip {trip_id} goes back in time at stop index {stop_index}"
            ),
            Self::StopRoutesMismatch { stop_id } => write!(
                f,
                "stop_routes for stop {stop_id} does not match the routes that call there in route_stops"
            ),
            Self::InvalidUtf8 { field, index } => {
                write!(f, "invalid UTF-8 in {field} at entry {index}")
            }
            Self::CancelBpsOutOfRange { profile_id, value } => write!(
                f,
                "p_cancel_bps[{profile_id}] = {value} exceeds {MAX_CANCEL_BPS}"
            ),
            Self::DelayQuantilesNotMonotonic {
                profile_id,
                quantile_index,
            } => write!(
                f,
                "delay_quantiles_s for profile {profile_id} is not monotonic at index {quantile_index}"
            ),
            Self::InvalidArrayLength {
                field,
                expected,
                actual,
            } => write!(
                f,
                "invalid length for {field}: expected {expected}, got {actual}"
            ),
            Self::DelayProfileOutOfBounds {
                trip_id,
                profile_id,
                num_profiles,
            } => write!(
                f,
                "trip {trip_id} references delay profile {profile_id} >= {num_profiles}"
            ),
            Self::StationCountMismatch {
                walks_stations,
                timetable_stops,
            } => write!(
                f,
                "walk table station count ({walks_stations}) exceeds timetable stop count ({timetable_stops})"
            ),
        }
    }
}

impl std::error::Error for SnapshotError {}

/// Bounds-checked cursor for little-endian binary decoding.
struct ByteReader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    const fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    const fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.pos)
    }

    fn take(&mut self, len: usize, context: &'static str) -> Result<&'a [u8], SnapshotError> {
        let end = self
            .pos
            .checked_add(len)
            .ok_or(SnapshotError::ArithmeticOverflow { context })?;
        if end > self.bytes.len() {
            return Err(SnapshotError::UnexpectedEof {
                context,
                needed: len,
                remaining: self.remaining(),
            });
        }
        let slice = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn read_magic(&mut self, expected: [u8; 4]) -> Result<(), SnapshotError> {
        let raw = self.take(4, "magic")?;
        let actual = [raw[0], raw[1], raw[2], raw[3]];
        if actual != expected {
            return Err(SnapshotError::InvalidMagic { expected, actual });
        }
        Ok(())
    }

    fn read_u16(&mut self, context: &'static str) -> Result<u16, SnapshotError> {
        let raw = self.take(2, context)?;
        Ok(u16::from_le_bytes([raw[0], raw[1]]))
    }

    fn read_u32(&mut self, context: &'static str) -> Result<u32, SnapshotError> {
        let raw = self.take(4, context)?;
        Ok(u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]))
    }

    fn read_vec_u8(
        &mut self,
        count: usize,
        context: &'static str,
    ) -> Result<Vec<u8>, SnapshotError> {
        Ok(self.take(count, context)?.to_vec())
    }

    fn read_vec_u16(
        &mut self,
        count: usize,
        context: &'static str,
    ) -> Result<Vec<u16>, SnapshotError> {
        let byte_len = count
            .checked_mul(2)
            .ok_or(SnapshotError::ArithmeticOverflow { context })?;
        let raw = self.take(byte_len, context)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.as_chunks::<2>().0 {
            out.push(u16::from_le_bytes(*chunk));
        }
        Ok(out)
    }

    fn read_vec_i16(
        &mut self,
        count: usize,
        context: &'static str,
    ) -> Result<Vec<i16>, SnapshotError> {
        let byte_len = count
            .checked_mul(2)
            .ok_or(SnapshotError::ArithmeticOverflow { context })?;
        let raw = self.take(byte_len, context)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.as_chunks::<2>().0 {
            out.push(i16::from_le_bytes(*chunk));
        }
        Ok(out)
    }

    fn read_vec_u32(
        &mut self,
        count: usize,
        context: &'static str,
    ) -> Result<Vec<u32>, SnapshotError> {
        let byte_len = count
            .checked_mul(4)
            .ok_or(SnapshotError::ArithmeticOverflow { context })?;
        let raw = self.take(byte_len, context)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.as_chunks::<4>().0 {
            out.push(u32::from_le_bytes(*chunk));
        }
        Ok(out)
    }

    fn read_vec_u64(
        &mut self,
        count: usize,
        context: &'static str,
    ) -> Result<Vec<u64>, SnapshotError> {
        let byte_len = count
            .checked_mul(8)
            .ok_or(SnapshotError::ArithmeticOverflow { context })?;
        let raw = self.take(byte_len, context)?;
        let mut out = Vec::with_capacity(count);
        for chunk in raw.as_chunks::<8>().0 {
            out.push(u64::from_le_bytes(*chunk));
        }
        Ok(out)
    }

    const fn position(&self) -> usize {
        self.pos
    }
}

fn validate_strictly_ascending_u64(values: &[u64]) -> Result<(), SnapshotError> {
    for idx in 1..values.len() {
        if values[idx] <= values[idx - 1] {
            return Err(SnapshotError::HexIndicesNotStrictlyAscending { index: idx });
        }
    }
    Ok(())
}

fn validate_csr(
    offsets: &[u32],
    expected_items: usize,
    expected_total: usize,
    field: &'static str,
) -> Result<(), SnapshotError> {
    let expected_len = expected_items
        .checked_add(1)
        .ok_or(SnapshotError::ArithmeticOverflow { context: field })?;
    if offsets.len() != expected_len {
        return Err(SnapshotError::InvalidArrayLength {
            field,
            expected: expected_len,
            actual: offsets.len(),
        });
    }
    if offsets[0] != 0 {
        return Err(SnapshotError::InvalidCsrOffsets {
            field,
            detail: "first offset must be 0",
        });
    }
    for pair in offsets.windows(2) {
        if pair[1] < pair[0] {
            return Err(SnapshotError::InvalidCsrOffsets {
                field,
                detail: "offsets must be monotonically non-decreasing",
            });
        }
    }
    let last = usize::try_from(offsets[expected_items])
        .map_err(|_| SnapshotError::ArithmeticOverflow { context: field })?;
    if last != expected_total {
        return Err(SnapshotError::InvalidCsrOffsets {
            field,
            detail: "final offset does not match item count",
        });
    }
    Ok(())
}

fn validate_utf8_csr(
    offsets: &[u32],
    utf8_bytes: &[u8],
    expected_items: usize,
    field: &'static str,
) -> Result<(), SnapshotError> {
    validate_csr(offsets, expected_items, utf8_bytes.len(), field)?;
    for idx in 0..expected_items {
        let start = offsets[idx] as usize;
        let end = offsets[idx + 1] as usize;
        if std::str::from_utf8(&utf8_bytes[start..end]).is_err() {
            return Err(SnapshotError::InvalidUtf8 { field, index: idx });
        }
    }
    Ok(())
}

fn u32_from_usize(value: usize, context: &'static str) -> Result<u32, SnapshotError> {
    u32::try_from(value).map_err(|_| SnapshotError::ArithmeticOverflow { context })
}

fn checked_add(a: usize, b: usize, context: &'static str) -> Result<usize, SnapshotError> {
    a.checked_add(b)
        .ok_or(SnapshotError::ArithmeticOverflow { context })
}

fn checked_mul(a: usize, b: usize, context: &'static str) -> Result<usize, SnapshotError> {
    a.checked_mul(b)
        .ok_or(SnapshotError::ArithmeticOverflow { context })
}

/// Decoded `h3_walks.bin` station-to-H3 walk graph.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalkTable {
    pub flags: u16,
    pub hex_h3_indices: Vec<u64>,
    pub station_edge_offsets: Vec<u32>,
    pub edge_hex_ids: Vec<u16>,
    pub edge_walk_mins: Vec<u8>,
}

impl WalkTable {
    /// Validates structural invariants of this walk table.
    pub fn validate(&self) -> Result<(), SnapshotError> {
        if self.flags != 0 {
            return Err(SnapshotError::UnsupportedWalkFlags { flags: self.flags });
        }
        let num_hexes = self.hex_h3_indices.len();
        if num_hexes > MAX_HEXES {
            return Err(SnapshotError::CountOutOfRange {
                field: "num_hexes",
                value: num_hexes,
                max: MAX_HEXES,
            });
        }
        validate_strictly_ascending_u64(&self.hex_h3_indices)?;

        if self.station_edge_offsets.is_empty() {
            return Err(SnapshotError::InvalidCsrOffsets {
                field: "station_edge_offsets",
                detail: "offsets must contain at least one element",
            });
        }
        let num_stations = self.station_edge_offsets.len() - 1;
        let num_edges = self.edge_hex_ids.len();
        if self.edge_walk_mins.len() != num_edges {
            return Err(SnapshotError::InvalidArrayLength {
                field: "edge_walk_mins",
                expected: num_edges,
                actual: self.edge_walk_mins.len(),
            });
        }
        validate_csr(
            &self.station_edge_offsets,
            num_stations,
            num_edges,
            "station_edge_offsets",
        )?;

        for (idx, &hex_id) in self.edge_hex_ids.iter().enumerate() {
            if usize::from(hex_id) >= num_hexes {
                return Err(SnapshotError::IndexOutOfBounds {
                    field: "edge_hex_ids",
                    index: idx,
                    value: usize::from(hex_id),
                    limit: num_hexes,
                });
            }
        }
        for station_id in 0..num_stations {
            let (ids, _) = self.station_edges(station_id);
            if !ids.is_sorted_by(|a, b| a < b) {
                return Err(SnapshotError::WalkEdgesNotStrictlyAscending { station_id });
            }
        }
        for (idx, &walk_mins) in self.edge_walk_mins.iter().enumerate() {
            if walk_mins > MAX_WALK_MINS {
                return Err(SnapshotError::WalkMinsOutOfRange {
                    edge_index: idx,
                    value: walk_mins,
                });
            }
        }
        Ok(())
    }

    /// Decodes a `WalkTable` from canonical `h3_walks.bin` bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, SnapshotError> {
        let mut reader = ByteReader::new(bytes);
        reader.read_magic(MAGIC_WALKS)?;
        let version = reader.read_u16("version")?;
        if version != SNAPSHOT_VERSION {
            return Err(SnapshotError::UnsupportedVersion {
                expected: SNAPSHOT_VERSION,
                actual: version,
            });
        }
        let flags = reader.read_u16("flags")?;
        let num_hexes = reader.read_u32("num_hexes")? as usize;
        let num_stations = reader.read_u32("num_stations")? as usize;
        let num_edges = reader.read_u32("num_edges")? as usize;

        if num_hexes > MAX_HEXES {
            return Err(SnapshotError::CountOutOfRange {
                field: "num_hexes",
                value: num_hexes,
                max: MAX_HEXES,
            });
        }

        let offsets_len = checked_add(num_stations, 1, "station_edge_offsets len")?;
        let expected_len = checked_add(
            20,
            checked_add(
                checked_mul(8, num_hexes, "hex_h3_indices bytes")?,
                checked_add(
                    checked_mul(4, offsets_len, "station_edge_offsets bytes")?,
                    checked_mul(3, num_edges, "walk edges bytes")?,
                    "walks body bytes",
                )?,
                "walks body bytes",
            )?,
            "h3_walks.bin total bytes",
        )?;
        if bytes.len() != expected_len {
            return Err(SnapshotError::LengthMismatch {
                expected: expected_len,
                actual: bytes.len(),
            });
        }

        let hex_h3_indices = reader.read_vec_u64(num_hexes, "hex_h3_indices")?;
        let station_edge_offsets = reader.read_vec_u32(offsets_len, "station_edge_offsets")?;
        let edge_hex_ids = reader.read_vec_u16(num_edges, "edge_hex_ids")?;
        let edge_walk_mins = reader.read_vec_u8(num_edges, "edge_walk_mins")?;

        debug_assert_eq!(reader.position(), bytes.len());

        let table = Self {
            flags,
            hex_h3_indices,
            station_edge_offsets,
            edge_hex_ids,
            edge_walk_mins,
        };
        table.validate()?;
        Ok(table)
    }

    /// Encodes this `WalkTable` into canonical `h3_walks.bin` bytes.
    pub fn to_bytes(&self) -> Result<Vec<u8>, SnapshotError> {
        self.validate()?;
        let num_hexes = self.hex_h3_indices.len();
        let num_stations = self.station_edge_offsets.len() - 1;
        let num_edges = self.edge_hex_ids.len();

        let total_len = checked_add(
            20,
            checked_add(
                checked_mul(8, num_hexes, "hex_h3_indices bytes")?,
                checked_add(
                    checked_mul(4, self.station_edge_offsets.len(), "offsets bytes")?,
                    checked_mul(3, num_edges, "edges bytes")?,
                    "walks body bytes",
                )?,
                "walks body bytes",
            )?,
            "h3_walks.bin total bytes",
        )?;

        let mut out = Vec::with_capacity(total_len);
        out.extend_from_slice(&MAGIC_WALKS);
        out.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
        out.extend_from_slice(&self.flags.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_hexes, "num_hexes")?.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_stations, "num_stations")?.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_edges, "num_edges")?.to_le_bytes());

        for &h3 in &self.hex_h3_indices {
            out.extend_from_slice(&h3.to_le_bytes());
        }
        for &offset in &self.station_edge_offsets {
            out.extend_from_slice(&offset.to_le_bytes());
        }
        for &hex_id in &self.edge_hex_ids {
            out.extend_from_slice(&hex_id.to_le_bytes());
        }
        out.extend_from_slice(&self.edge_walk_mins);

        debug_assert_eq!(out.len(), total_len);
        Ok(out)
    }

    /// Returns the number of H3 hexes in this table.
    pub const fn num_hexes(&self) -> usize {
        self.hex_h3_indices.len()
    }

    /// Returns the number of stations indexed in this table.
    pub const fn num_stations(&self) -> usize {
        self.station_edge_offsets.len().saturating_sub(1)
    }

    /// Returns the number of station-to-hex walk edges.
    pub const fn num_edges(&self) -> usize {
        self.edge_hex_ids.len()
    }

    /// Returns slices `(hex_ids, walk_mins)` for all walk edges leaving `station_id`.
    pub fn station_edges(&self, station_id: usize) -> (&[u16], &[u8]) {
        let start = self.station_edge_offsets[station_id] as usize;
        let end = self.station_edge_offsets[station_id + 1] as usize;
        (
            &self.edge_hex_ids[start..end],
            &self.edge_walk_mins[start..end],
        )
    }

    /// Looks up the compact hex index for an H3 Res-9 integer index via binary search.
    pub fn find_hex_index(&self, h3_index: u64) -> Option<usize> {
        self.hex_h3_indices.binary_search(&h3_index).ok()
    }

    /// Verifies that the walk table's stations fit within a `Timetable`.
    pub fn validate_against_timetable(&self, timetable: &Timetable) -> Result<(), SnapshotError> {
        if self.num_stations() > timetable.num_stops() {
            return Err(SnapshotError::StationCountMismatch {
                walks_stations: self.num_stations(),
                timetable_stops: timetable.num_stops(),
            });
        }
        Ok(())
    }
}

/// Decoded rent bands, sale price, and sold-price sample metadata for a single H3 hex.
///
/// Zero entries in `rents.bin` represent missing data and are returned as `None`.
/// `last_sold_days` stores days since 1970-01-01 UTC (`0` decoded as `None`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct HexRentRecord {
    pub median_rent_gbp: Option<u16>,
    pub median_rent_1bed_gbp: Option<u16>,
    pub median_rent_2bed_gbp: Option<u16>,
    pub median_rent_3bed_gbp: Option<u16>,
    pub median_price_k_gbp: Option<u16>,
    pub price_sales_count: Option<u16>,
    pub last_sold_days: Option<u16>,
}

/// Decoded `rents.bin` H3 hex rent and property price snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RentTable {
    pub flags: u16,
    pub hex_h3_indices: Vec<u64>,
    pub median_rent_gbp: Vec<u16>,
    pub median_rent_1bed_gbp: Vec<u16>,
    pub median_rent_2bed_gbp: Vec<u16>,
    pub median_rent_3bed_gbp: Vec<u16>,
    pub median_price_k_gbp: Vec<u16>,
    pub price_sales_count: Vec<u16>,
    pub last_sold_days: Vec<u16>,
}

impl RentTable {
    /// Validates structural invariants of this rent table.
    pub fn validate(&self) -> Result<(), SnapshotError> {
        if self.flags != 0 {
            return Err(SnapshotError::UnsupportedRentFlags { flags: self.flags });
        }
        let num_hexes = self.hex_h3_indices.len();
        validate_strictly_ascending_u64(&self.hex_h3_indices)?;
        for (field, values) in [
            ("median_rent_gbp", &self.median_rent_gbp),
            ("median_rent_1bed_gbp", &self.median_rent_1bed_gbp),
            ("median_rent_2bed_gbp", &self.median_rent_2bed_gbp),
            ("median_rent_3bed_gbp", &self.median_rent_3bed_gbp),
            ("median_price_k_gbp", &self.median_price_k_gbp),
            ("price_sales_count", &self.price_sales_count),
            ("last_sold_days", &self.last_sold_days),
        ] {
            if values.len() != num_hexes {
                return Err(SnapshotError::InvalidArrayLength {
                    field,
                    expected: num_hexes,
                    actual: values.len(),
                });
            }
        }
        Ok(())
    }

    /// Decodes a `RentTable` from canonical `LCMR` v3 or legacy `LCMR` v1/v2 bytes.
    ///
    /// Legacy v2 payloads omit `price_sales_count` and `last_sold_days` and
    /// decode both arrays as `0` (missing). Legacy v1 payloads also omit the
    /// three bedroom-band arrays and decode them as `0`.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, SnapshotError> {
        let mut reader = ByteReader::new(bytes);
        reader.read_magic(MAGIC_RENTS)?;
        let version = reader.read_u16("version")?;
        let bytes_per_hex = match version {
            RENTS_VERSION_V1 => 12usize,
            RENTS_VERSION_V2 => 18usize,
            RENTS_VERSION_V3 => 22usize,
            other => {
                return Err(SnapshotError::UnsupportedVersion {
                    expected: RENTS_VERSION_V3,
                    actual: other,
                });
            }
        };
        let flags = reader.read_u16("flags")?;
        let num_hexes = reader.read_u32("num_hexes")? as usize;

        let expected_len = checked_add(
            12,
            checked_mul(bytes_per_hex, num_hexes, "rents body bytes")?,
            "rents.bin total bytes",
        )?;
        if bytes.len() != expected_len {
            return Err(SnapshotError::LengthMismatch {
                expected: expected_len,
                actual: bytes.len(),
            });
        }

        let hex_h3_indices = reader.read_vec_u64(num_hexes, "hex_h3_indices")?;
        let median_rent_gbp = reader.read_vec_u16(num_hexes, "median_rent_gbp")?;
        let (median_rent_1bed_gbp, median_rent_2bed_gbp, median_rent_3bed_gbp) =
            if version >= RENTS_VERSION_V2 {
                (
                    reader.read_vec_u16(num_hexes, "median_rent_1bed_gbp")?,
                    reader.read_vec_u16(num_hexes, "median_rent_2bed_gbp")?,
                    reader.read_vec_u16(num_hexes, "median_rent_3bed_gbp")?,
                )
            } else {
                (vec![0; num_hexes], vec![0; num_hexes], vec![0; num_hexes])
            };
        let median_price_k_gbp = reader.read_vec_u16(num_hexes, "median_price_k_gbp")?;
        let (price_sales_count, last_sold_days) = if version == RENTS_VERSION_V3 {
            (
                reader.read_vec_u16(num_hexes, "price_sales_count")?,
                reader.read_vec_u16(num_hexes, "last_sold_days")?,
            )
        } else {
            (vec![0; num_hexes], vec![0; num_hexes])
        };

        debug_assert_eq!(reader.position(), bytes.len());

        let table = Self {
            flags,
            hex_h3_indices,
            median_rent_gbp,
            median_rent_1bed_gbp,
            median_rent_2bed_gbp,
            median_rent_3bed_gbp,
            median_price_k_gbp,
            price_sales_count,
            last_sold_days,
        };
        table.validate()?;
        Ok(table)
    }

    /// Encodes this `RentTable` into canonical `LCMR` v3 `rents.bin` bytes.
    pub fn to_bytes(&self) -> Result<Vec<u8>, SnapshotError> {
        self.validate()?;
        let num_hexes = self.hex_h3_indices.len();
        let total_len = checked_add(
            12,
            checked_mul(22, num_hexes, "rents body bytes")?,
            "rents.bin total bytes",
        )?;

        let mut out = Vec::with_capacity(total_len);
        out.extend_from_slice(&MAGIC_RENTS);
        out.extend_from_slice(&RENTS_VERSION_V3.to_le_bytes());
        out.extend_from_slice(&self.flags.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_hexes, "num_hexes")?.to_le_bytes());

        for &h3 in &self.hex_h3_indices {
            out.extend_from_slice(&h3.to_le_bytes());
        }
        for &rent in &self.median_rent_gbp {
            out.extend_from_slice(&rent.to_le_bytes());
        }
        for &rent in &self.median_rent_1bed_gbp {
            out.extend_from_slice(&rent.to_le_bytes());
        }
        for &rent in &self.median_rent_2bed_gbp {
            out.extend_from_slice(&rent.to_le_bytes());
        }
        for &rent in &self.median_rent_3bed_gbp {
            out.extend_from_slice(&rent.to_le_bytes());
        }
        for &price in &self.median_price_k_gbp {
            out.extend_from_slice(&price.to_le_bytes());
        }
        for &count in &self.price_sales_count {
            out.extend_from_slice(&count.to_le_bytes());
        }
        for &days in &self.last_sold_days {
            out.extend_from_slice(&days.to_le_bytes());
        }

        debug_assert_eq!(out.len(), total_len);
        Ok(out)
    }

    /// Returns the number of H3 hexes in this rent table.
    pub const fn num_hexes(&self) -> usize {
        self.hex_h3_indices.len()
    }

    /// Looks up `(median_rent_gbp, median_price_k_gbp)` for an H3 index.
    /// Zero values indicate missing data and are returned as `None`.
    pub fn lookup_h3(&self, h3_index: u64) -> Option<(Option<u16>, Option<u16>)> {
        let record = self.lookup_bands(h3_index)?;
        Some((record.median_rent_gbp, record.median_price_k_gbp))
    }

    /// Looks up all rent bands, sale price, and sold-price sample metadata for an H3 index.
    /// Zero values indicate missing data and are returned as `None`.
    pub fn lookup_bands(&self, h3_index: u64) -> Option<HexRentRecord> {
        let idx = self.hex_h3_indices.binary_search(&h3_index).ok()?;
        let nonzero = |value: u16| (value != 0).then_some(value);
        Some(HexRentRecord {
            median_rent_gbp: nonzero(self.median_rent_gbp[idx]),
            median_rent_1bed_gbp: nonzero(self.median_rent_1bed_gbp[idx]),
            median_rent_2bed_gbp: nonzero(self.median_rent_2bed_gbp[idx]),
            median_rent_3bed_gbp: nonzero(self.median_rent_3bed_gbp[idx]),
            median_price_k_gbp: nonzero(self.median_price_k_gbp[idx]),
            price_sales_count: nonzero(self.price_sales_count[idx]),
            last_sold_days: nonzero(self.last_sold_days[idx]),
        })
    }
}

/// Decoded `delays.bin` cancellation and empirical delay quantile profiles.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelayTable {
    pub flags: u16,
    pub p_cancel_bps: Vec<u16>,
    pub delay_quantiles_s: Vec<i16>,
}

impl DelayTable {
    /// Validates structural invariants of this delay table.
    pub fn validate(&self) -> Result<(), SnapshotError> {
        let num_profiles = self.p_cancel_bps.len();
        let expected_quantiles =
            checked_mul(DELAY_QUANTILE_COUNT, num_profiles, "delay_quantiles_s len")?;
        if self.delay_quantiles_s.len() != expected_quantiles {
            return Err(SnapshotError::InvalidArrayLength {
                field: "delay_quantiles_s",
                expected: expected_quantiles,
                actual: self.delay_quantiles_s.len(),
            });
        }
        for (profile_id, &bps) in self.p_cancel_bps.iter().enumerate() {
            if bps > MAX_CANCEL_BPS {
                return Err(SnapshotError::CancelBpsOutOfRange {
                    profile_id,
                    value: bps,
                });
            }
        }
        for (profile_id, chunk) in self
            .delay_quantiles_s
            .as_chunks::<DELAY_QUANTILE_COUNT>()
            .0
            .iter()
            .enumerate()
        {
            for idx in 1..DELAY_QUANTILE_COUNT {
                if chunk[idx] < chunk[idx - 1] {
                    return Err(SnapshotError::DelayQuantilesNotMonotonic {
                        profile_id,
                        quantile_index: idx,
                    });
                }
            }
        }
        Ok(())
    }

    /// Decodes a `DelayTable` from canonical `delays.bin` bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, SnapshotError> {
        let mut reader = ByteReader::new(bytes);
        reader.read_magic(MAGIC_DELAYS)?;
        let version = reader.read_u16("version")?;
        if version != SNAPSHOT_VERSION {
            return Err(SnapshotError::UnsupportedVersion {
                expected: SNAPSHOT_VERSION,
                actual: version,
            });
        }
        let flags = reader.read_u16("flags")?;
        let num_profiles = reader.read_u32("num_profiles")? as usize;

        let expected_len = checked_add(
            12,
            checked_add(
                checked_mul(2, num_profiles, "p_cancel_bps bytes")?,
                checked_mul(18, num_profiles, "delay_quantiles_s bytes")?,
                "delays body bytes",
            )?,
            "delays.bin total bytes",
        )?;
        if bytes.len() != expected_len {
            return Err(SnapshotError::LengthMismatch {
                expected: expected_len,
                actual: bytes.len(),
            });
        }

        let p_cancel_bps = reader.read_vec_u16(num_profiles, "p_cancel_bps")?;
        let quantile_count = checked_mul(
            DELAY_QUANTILE_COUNT,
            num_profiles,
            "delay_quantiles_s count",
        )?;
        let delay_quantiles_s = reader.read_vec_i16(quantile_count, "delay_quantiles_s")?;

        debug_assert_eq!(reader.position(), bytes.len());

        let table = Self {
            flags,
            p_cancel_bps,
            delay_quantiles_s,
        };
        table.validate()?;
        Ok(table)
    }

    /// Encodes this `DelayTable` into canonical `delays.bin` bytes.
    pub fn to_bytes(&self) -> Result<Vec<u8>, SnapshotError> {
        self.validate()?;
        let num_profiles = self.p_cancel_bps.len();
        let total_len = checked_add(
            12,
            checked_mul(20, num_profiles, "delays body bytes")?,
            "delays.bin total bytes",
        )?;

        let mut out = Vec::with_capacity(total_len);
        out.extend_from_slice(&MAGIC_DELAYS);
        out.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
        out.extend_from_slice(&self.flags.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_profiles, "num_profiles")?.to_le_bytes());

        for &bps in &self.p_cancel_bps {
            out.extend_from_slice(&bps.to_le_bytes());
        }
        for &q in &self.delay_quantiles_s {
            out.extend_from_slice(&q.to_le_bytes());
        }

        debug_assert_eq!(out.len(), total_len);
        Ok(out)
    }

    /// Returns the number of delay profiles.
    pub const fn num_profiles(&self) -> usize {
        self.p_cancel_bps.len()
    }

    /// Returns the 9 quantile values `[p10, p25, p50, p60, p70, p80, p90, p95, p99]`
    /// in seconds for `profile_id`.
    pub fn quantiles(&self, profile_id: usize) -> &[i16] {
        let start = profile_id * DELAY_QUANTILE_COUNT;
        &self.delay_quantiles_s[start..start + DELAY_QUANTILE_COUNT]
    }

    /// Returns the P50 delay in seconds for `profile_id`.
    pub fn p50_delay_s(&self, profile_id: usize) -> i16 {
        self.quantiles(profile_id)[2]
    }

    /// Returns the P90 delay in seconds for `profile_id`.
    pub fn p90_delay_s(&self, profile_id: usize) -> i16 {
        self.quantiles(profile_id)[6]
    }
}

/// Decoded `timetable.bin` Structure-of-Arrays RAPTOR timetable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Timetable {
    pub flags: u16,
    pub stop_route_offsets: Vec<u32>,
    pub stop_routes: Vec<u16>,
    pub route_stop_offsets: Vec<u32>,
    pub route_trip_offsets: Vec<u32>,
    pub route_mode: Vec<u8>,
    pub route_line_id: Vec<u16>,
    pub route_stops: Vec<u16>,
    pub trip_stop_time_offsets: Vec<u32>,
    pub trip_window_mask: Vec<u8>,
    pub trip_delay_profile_id: Vec<u16>,
    pub arrival_mins: Vec<u16>,
    pub departure_mins: Vec<u16>,
    pub transfer_offsets: Vec<u32>,
    pub transfer_to_stop: Vec<u16>,
    pub transfer_walk_mins: Vec<u8>,
    pub stop_name_offsets: Vec<u32>,
    pub stop_names_utf8: Vec<u8>,
    pub route_name_offsets: Vec<u32>,
    pub route_names_utf8: Vec<u8>,
    // Precomputed transpose of outgoing transfers for O(1) Reverse-RAPTOR lookups.
    rev_transfer_offsets: Vec<u32>,
    rev_transfer_from_stop: Vec<u16>,
    rev_transfer_walk_mins: Vec<u8>,
}

/// Raw fields used to construct a validated [`Timetable`] in Rust code.
#[derive(Debug, Clone)]
pub struct TimetableParts {
    pub flags: u16,
    pub stop_route_offsets: Vec<u32>,
    pub stop_routes: Vec<u16>,
    pub route_stop_offsets: Vec<u32>,
    pub route_trip_offsets: Vec<u32>,
    pub route_mode: Vec<u8>,
    pub route_line_id: Vec<u16>,
    pub route_stops: Vec<u16>,
    pub trip_stop_time_offsets: Vec<u32>,
    pub trip_window_mask: Vec<u8>,
    pub trip_delay_profile_id: Vec<u16>,
    pub arrival_mins: Vec<u16>,
    pub departure_mins: Vec<u16>,
    pub transfer_offsets: Vec<u32>,
    pub transfer_to_stop: Vec<u16>,
    pub transfer_walk_mins: Vec<u8>,
    pub stop_name_offsets: Vec<u32>,
    pub stop_names_utf8: Vec<u8>,
    pub route_name_offsets: Vec<u32>,
    pub route_names_utf8: Vec<u8>,
}

impl Timetable {
    /// Constructs and validates a `Timetable` from its `SoA` components,
    /// precomputing the reverse transfer CSR for Reverse-RAPTOR.
    pub fn from_parts(parts: TimetableParts) -> Result<Self, SnapshotError> {
        let mut timetable = Self {
            flags: parts.flags,
            stop_route_offsets: parts.stop_route_offsets,
            stop_routes: parts.stop_routes,
            route_stop_offsets: parts.route_stop_offsets,
            route_trip_offsets: parts.route_trip_offsets,
            route_mode: parts.route_mode,
            route_line_id: parts.route_line_id,
            route_stops: parts.route_stops,
            trip_stop_time_offsets: parts.trip_stop_time_offsets,
            trip_window_mask: parts.trip_window_mask,
            trip_delay_profile_id: parts.trip_delay_profile_id,
            arrival_mins: parts.arrival_mins,
            departure_mins: parts.departure_mins,
            transfer_offsets: parts.transfer_offsets,
            transfer_to_stop: parts.transfer_to_stop,
            transfer_walk_mins: parts.transfer_walk_mins,
            stop_name_offsets: parts.stop_name_offsets,
            stop_names_utf8: parts.stop_names_utf8,
            route_name_offsets: parts.route_name_offsets,
            route_names_utf8: parts.route_names_utf8,
            rev_transfer_offsets: Vec::new(),
            rev_transfer_from_stop: Vec::new(),
            rev_transfer_walk_mins: Vec::new(),
        };
        timetable.validate()?;
        timetable.rebuild_reverse_transfers();
        Ok(timetable)
    }

    fn rebuild_reverse_transfers(&mut self) {
        let num_stops = self.num_stops();
        let num_transfers = self.transfer_to_stop.len();
        let mut counts = vec![0u32; num_stops];
        for &to_stop in &self.transfer_to_stop {
            counts[usize::from(to_stop)] += 1;
        }
        let mut offsets = Vec::with_capacity(num_stops + 1);
        let mut running = 0u32;
        offsets.push(0);
        for &c in &counts {
            running += c;
            offsets.push(running);
        }
        let mut cursors = offsets[..num_stops].to_vec();
        let mut rev_from = vec![0u16; num_transfers];
        let mut rev_walk = vec![0u8; num_transfers];

        for from_stop in 0..num_stops {
            let start = self.transfer_offsets[from_stop] as usize;
            let end = self.transfer_offsets[from_stop + 1] as usize;
            for edge_idx in start..end {
                let to_stop = usize::from(self.transfer_to_stop[edge_idx]);
                let pos = cursors[to_stop] as usize;
                rev_from[pos] = from_stop as u16;
                rev_walk[pos] = self.transfer_walk_mins[edge_idx];
                cursors[to_stop] += 1;
            }
        }

        self.rev_transfer_offsets = offsets;
        self.rev_transfer_from_stop = rev_from;
        self.rev_transfer_walk_mins = rev_walk;
    }

    /// Checks that times along every trip never decrease and stay within the
    /// service day. Skips `NOT_SERVED` entries.
    fn validate_stop_times(&self) -> Result<(), SnapshotError> {
        for trip_id in 0..self.num_trips() {
            let (arrivals, departures) = self.trip_stop_times(trip_id);
            let mut previous = 0;
            for (stop_index, (&arrival, &departure)) in arrivals.iter().zip(departures).enumerate()
            {
                for value in [arrival, departure] {
                    if value == NOT_SERVED {
                        continue;
                    }
                    if value > MAX_STOP_TIME_MINS {
                        return Err(SnapshotError::StopTimeOutOfRange {
                            trip_id,
                            stop_index,
                            value,
                        });
                    }
                    if value < previous {
                        return Err(SnapshotError::StopTimesDecreasing {
                            trip_id,
                            stop_index,
                        });
                    }
                    previous = value;
                }
            }
        }
        Ok(())
    }

    /// Checks that `stop_routes` lists exactly the routes calling at each stop,
    /// once each and in ascending order.
    ///
    /// Visits routes in ascending order and advances one cursor per stop, so
    /// each call must match the next entry in that stop's list.
    fn validate_stop_routes(&self) -> Result<(), SnapshotError> {
        let num_stops = self.num_stops();
        let mut listed = vec![0usize; num_stops];
        for route_id in 0..self.num_routes() {
            let route = route_id as u16;
            for &stop in self.stops_of_route(route_id) {
                let stop_id = usize::from(stop);
                let routes = self.routes_at_stop(stop_id);
                let next = listed[stop_id];
                // Loop routes call at the same stop twice but are listed once.
                if next > 0 && routes[next - 1] == route {
                    continue;
                }
                if routes.get(next) != Some(&route) {
                    return Err(SnapshotError::StopRoutesMismatch { stop_id });
                }
                listed[stop_id] += 1;
            }
        }
        // Reject leftover entries for routes that never call at the stop.
        match (0..num_stops).find(|&stop| listed[stop] != self.routes_at_stop(stop).len()) {
            Some(stop_id) => Err(SnapshotError::StopRoutesMismatch { stop_id }),
            None => Ok(()),
        }
    }

    /// Validates all CSR offsets, array lengths, indices, stop times, stop-to-route
    /// consistency, and UTF-8 strings.
    pub fn validate(&self) -> Result<(), SnapshotError> {
        if self.stop_route_offsets.is_empty() {
            return Err(SnapshotError::InvalidCsrOffsets {
                field: "stop_route_offsets",
                detail: "offsets must contain at least one element",
            });
        }
        if self.route_stop_offsets.is_empty() {
            return Err(SnapshotError::InvalidCsrOffsets {
                field: "route_stop_offsets",
                detail: "offsets must contain at least one element",
            });
        }
        if self.trip_stop_time_offsets.is_empty() {
            return Err(SnapshotError::InvalidCsrOffsets {
                field: "trip_stop_time_offsets",
                detail: "offsets must contain at least one element",
            });
        }

        let num_stops = self.stop_route_offsets.len() - 1;
        let num_routes = self.route_stop_offsets.len() - 1;
        let num_trips = self.trip_stop_time_offsets.len() - 1;
        let num_route_stops = self.route_stops.len();
        let num_stop_times = self.arrival_mins.len();
        let num_transfers = self.transfer_to_stop.len();
        let num_stop_routes = self.stop_routes.len();

        if num_stops > MAX_STOPS {
            return Err(SnapshotError::CountOutOfRange {
                field: "num_stops",
                value: num_stops,
                max: MAX_STOPS,
            });
        }
        if num_routes > MAX_ROUTES {
            return Err(SnapshotError::CountOutOfRange {
                field: "num_routes",
                value: num_routes,
                max: MAX_ROUTES,
            });
        }

        validate_csr(
            &self.stop_route_offsets,
            num_stops,
            num_stop_routes,
            "stop_route_offsets",
        )?;
        for (idx, &route_id) in self.stop_routes.iter().enumerate() {
            if usize::from(route_id) >= num_routes {
                return Err(SnapshotError::IndexOutOfBounds {
                    field: "stop_routes",
                    index: idx,
                    value: usize::from(route_id),
                    limit: num_routes,
                });
            }
        }

        validate_csr(
            &self.route_stop_offsets,
            num_routes,
            num_route_stops,
            "route_stop_offsets",
        )?;
        validate_csr(
            &self.route_trip_offsets,
            num_routes,
            num_trips,
            "route_trip_offsets",
        )?;

        if self.route_mode.len() != num_routes {
            return Err(SnapshotError::InvalidArrayLength {
                field: "route_mode",
                expected: num_routes,
                actual: self.route_mode.len(),
            });
        }
        for &mode in &self.route_mode {
            let _ = TransitMode::from_u8(mode)?;
        }
        if self.route_line_id.len() != num_routes {
            return Err(SnapshotError::InvalidArrayLength {
                field: "route_line_id",
                expected: num_routes,
                actual: self.route_line_id.len(),
            });
        }

        for (idx, &stop_id) in self.route_stops.iter().enumerate() {
            if usize::from(stop_id) >= num_stops {
                return Err(SnapshotError::IndexOutOfBounds {
                    field: "route_stops",
                    index: idx,
                    value: usize::from(stop_id),
                    limit: num_stops,
                });
            }
        }

        validate_csr(
            &self.trip_stop_time_offsets,
            num_trips,
            num_stop_times,
            "trip_stop_time_offsets",
        )?;
        if self.trip_window_mask.len() != num_trips {
            return Err(SnapshotError::InvalidArrayLength {
                field: "trip_window_mask",
                expected: num_trips,
                actual: self.trip_window_mask.len(),
            });
        }
        if self.trip_delay_profile_id.len() != num_trips {
            return Err(SnapshotError::InvalidArrayLength {
                field: "trip_delay_profile_id",
                expected: num_trips,
                actual: self.trip_delay_profile_id.len(),
            });
        }
        if self.departure_mins.len() != num_stop_times {
            return Err(SnapshotError::InvalidArrayLength {
                field: "departure_mins",
                expected: num_stop_times,
                actual: self.departure_mins.len(),
            });
        }

        // Verify every trip on a route has the exact same stop count as the route.
        for route_id in 0..num_routes {
            let expected_stops = (self.route_stop_offsets[route_id + 1]
                - self.route_stop_offsets[route_id]) as usize;
            let trip_start = self.route_trip_offsets[route_id] as usize;
            let trip_end = self.route_trip_offsets[route_id + 1] as usize;
            for trip_id in trip_start..trip_end {
                let actual_stops = (self.trip_stop_time_offsets[trip_id + 1]
                    - self.trip_stop_time_offsets[trip_id])
                    as usize;
                if actual_stops != expected_stops {
                    return Err(SnapshotError::TripStopCountMismatch {
                        route_id,
                        trip_id,
                        expected: expected_stops,
                        actual: actual_stops,
                    });
                }
            }
        }

        self.validate_stop_times()?;
        self.validate_stop_routes()?;

        validate_csr(
            &self.transfer_offsets,
            num_stops,
            num_transfers,
            "transfer_offsets",
        )?;
        if self.transfer_walk_mins.len() != num_transfers {
            return Err(SnapshotError::InvalidArrayLength {
                field: "transfer_walk_mins",
                expected: num_transfers,
                actual: self.transfer_walk_mins.len(),
            });
        }
        for (idx, &to_stop) in self.transfer_to_stop.iter().enumerate() {
            if usize::from(to_stop) >= num_stops {
                return Err(SnapshotError::IndexOutOfBounds {
                    field: "transfer_to_stop",
                    index: idx,
                    value: usize::from(to_stop),
                    limit: num_stops,
                });
            }
        }

        validate_utf8_csr(
            &self.stop_name_offsets,
            &self.stop_names_utf8,
            num_stops,
            "stop_names_utf8",
        )?;
        validate_utf8_csr(
            &self.route_name_offsets,
            &self.route_names_utf8,
            num_routes,
            "route_names_utf8",
        )?;

        Ok(())
    }

    /// Verifies that every non-sentinel `trip_delay_profile_id` exists in `delays`.
    pub fn validate_against_delays(&self, delays: &DelayTable) -> Result<(), SnapshotError> {
        let num_profiles = delays.num_profiles();
        for (trip_id, &profile_id) in self.trip_delay_profile_id.iter().enumerate() {
            if profile_id != NO_DELAY_PROFILE && usize::from(profile_id) >= num_profiles {
                return Err(SnapshotError::DelayProfileOutOfBounds {
                    trip_id,
                    profile_id,
                    num_profiles,
                });
            }
        }
        Ok(())
    }

    /// Decodes a `Timetable` from canonical `timetable.bin` bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, SnapshotError> {
        let mut reader = ByteReader::new(bytes);
        reader.read_magic(MAGIC_TIMETABLE)?;
        let version = reader.read_u16("version")?;
        if version != SNAPSHOT_VERSION {
            return Err(SnapshotError::UnsupportedVersion {
                expected: SNAPSHOT_VERSION,
                actual: version,
            });
        }
        let flags = reader.read_u16("flags")?;
        let num_stops = reader.read_u32("num_stops")? as usize;
        let num_routes = reader.read_u32("num_routes")? as usize;
        let num_trips = reader.read_u32("num_trips")? as usize;
        let num_route_stops = reader.read_u32("num_route_stops")? as usize;
        let num_stop_times = reader.read_u32("num_stop_times")? as usize;
        let num_transfers = reader.read_u32("num_transfers")? as usize;
        let num_stop_routes = reader.read_u32("num_stop_routes")? as usize;

        if num_stops > MAX_STOPS {
            return Err(SnapshotError::CountOutOfRange {
                field: "num_stops",
                value: num_stops,
                max: MAX_STOPS,
            });
        }
        if num_routes > MAX_ROUTES {
            return Err(SnapshotError::CountOutOfRange {
                field: "num_routes",
                value: num_routes,
                max: MAX_ROUTES,
            });
        }

        let stop_offsets_len = checked_add(num_stops, 1, "stop CSR len")?;
        let route_offsets_len = checked_add(num_routes, 1, "route CSR len")?;
        let trip_offsets_len = checked_add(num_trips, 1, "trip CSR len")?;

        let stop_route_offsets = reader.read_vec_u32(stop_offsets_len, "stop_route_offsets")?;
        let stop_routes = reader.read_vec_u16(num_stop_routes, "stop_routes")?;
        let route_stop_offsets = reader.read_vec_u32(route_offsets_len, "route_stop_offsets")?;
        let route_trip_offsets = reader.read_vec_u32(route_offsets_len, "route_trip_offsets")?;
        let route_mode = reader.read_vec_u8(num_routes, "route_mode")?;
        let route_line_id = reader.read_vec_u16(num_routes, "route_line_id")?;
        let route_stops = reader.read_vec_u16(num_route_stops, "route_stops")?;
        let trip_stop_time_offsets =
            reader.read_vec_u32(trip_offsets_len, "trip_stop_time_offsets")?;
        let trip_window_mask = reader.read_vec_u8(num_trips, "trip_window_mask")?;
        let trip_delay_profile_id = reader.read_vec_u16(num_trips, "trip_delay_profile_id")?;
        let arrival_mins = reader.read_vec_u16(num_stop_times, "arrival_mins")?;
        let departure_mins = reader.read_vec_u16(num_stop_times, "departure_mins")?;
        let transfer_offsets = reader.read_vec_u32(stop_offsets_len, "transfer_offsets")?;
        let transfer_to_stop = reader.read_vec_u16(num_transfers, "transfer_to_stop")?;
        let transfer_walk_mins = reader.read_vec_u8(num_transfers, "transfer_walk_mins")?;

        let stop_name_offsets = reader.read_vec_u32(stop_offsets_len, "stop_name_offsets")?;
        let stop_names_len = stop_name_offsets[num_stops] as usize;
        let stop_names_utf8 = reader.read_vec_u8(stop_names_len, "stop_names_utf8")?;

        let route_name_offsets = reader.read_vec_u32(route_offsets_len, "route_name_offsets")?;
        let route_names_len = route_name_offsets[num_routes] as usize;
        let route_names_utf8 = reader.read_vec_u8(route_names_len, "route_names_utf8")?;

        if reader.position() != bytes.len() {
            return Err(SnapshotError::LengthMismatch {
                expected: reader.position(),
                actual: bytes.len(),
            });
        }

        Self::from_parts(TimetableParts {
            flags,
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

    /// Encodes this `Timetable` into canonical `timetable.bin` bytes.
    pub fn to_bytes(&self) -> Result<Vec<u8>, SnapshotError> {
        self.validate()?;
        let num_stops = self.num_stops();
        let num_routes = self.num_routes();
        let num_trips = self.num_trips();
        let num_route_stops = self.route_stops.len();
        let num_stop_times = self.arrival_mins.len();
        let num_transfers = self.transfer_to_stop.len();
        let num_stop_routes = self.stop_routes.len();

        let mut out = Vec::new();
        out.extend_from_slice(&MAGIC_TIMETABLE);
        out.extend_from_slice(&SNAPSHOT_VERSION.to_le_bytes());
        out.extend_from_slice(&self.flags.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_stops, "num_stops")?.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_routes, "num_routes")?.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_trips, "num_trips")?.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_route_stops, "num_route_stops")?.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_stop_times, "num_stop_times")?.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_transfers, "num_transfers")?.to_le_bytes());
        out.extend_from_slice(&u32_from_usize(num_stop_routes, "num_stop_routes")?.to_le_bytes());

        for &v in &self.stop_route_offsets {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.stop_routes {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.route_stop_offsets {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.route_trip_offsets {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&self.route_mode);
        for &v in &self.route_line_id {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.route_stops {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.trip_stop_time_offsets {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&self.trip_window_mask);
        for &v in &self.trip_delay_profile_id {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.arrival_mins {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.departure_mins {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.transfer_offsets {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for &v in &self.transfer_to_stop {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&self.transfer_walk_mins);
        for &v in &self.stop_name_offsets {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&self.stop_names_utf8);
        for &v in &self.route_name_offsets {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&self.route_names_utf8);

        Ok(out)
    }

    /// Returns the number of stops.
    pub const fn num_stops(&self) -> usize {
        self.stop_route_offsets.len().saturating_sub(1)
    }

    /// Returns the number of routes.
    pub const fn num_routes(&self) -> usize {
        self.route_stop_offsets.len().saturating_sub(1)
    }

    /// Returns the number of trips.
    pub const fn num_trips(&self) -> usize {
        self.trip_stop_time_offsets.len().saturating_sub(1)
    }

    /// Returns the UTF-8 display name of `stop_id`.
    pub fn stop_name(&self, stop_id: usize) -> &str {
        let start = self.stop_name_offsets[stop_id] as usize;
        let end = self.stop_name_offsets[stop_id + 1] as usize;
        // Validated on construction/decode.
        std::str::from_utf8(&self.stop_names_utf8[start..end]).unwrap_or("")
    }

    /// Returns the UTF-8 display name of `route_id`.
    pub fn route_name(&self, route_id: usize) -> &str {
        let start = self.route_name_offsets[route_id] as usize;
        let end = self.route_name_offsets[route_id + 1] as usize;
        std::str::from_utf8(&self.route_names_utf8[start..end]).unwrap_or("")
    }

    /// Returns the `TransitMode` of `route_id`.
    pub fn route_transit_mode(&self, route_id: usize) -> TransitMode {
        TransitMode::from_u8(self.route_mode[route_id]).unwrap_or(TransitMode::Tube)
    }

    /// Returns routes serving `stop_id`.
    pub fn routes_at_stop(&self, stop_id: usize) -> &[u16] {
        let start = self.stop_route_offsets[stop_id] as usize;
        let end = self.stop_route_offsets[stop_id + 1] as usize;
        &self.stop_routes[start..end]
    }

    /// Returns the ordered stop sequence for `route_id`.
    pub fn stops_of_route(&self, route_id: usize) -> &[u16] {
        let start = self.route_stop_offsets[route_id] as usize;
        let end = self.route_stop_offsets[route_id + 1] as usize;
        &self.route_stops[start..end]
    }

    /// Returns the range of trip indices belonging to `route_id`.
    pub fn trips_of_route(&self, route_id: usize) -> std::ops::Range<usize> {
        let start = self.route_trip_offsets[route_id] as usize;
        let end = self.route_trip_offsets[route_id + 1] as usize;
        start..end
    }

    /// Returns `(arrival_mins, departure_mins)` slices for `trip_id`.
    pub fn trip_stop_times(&self, trip_id: usize) -> (&[u16], &[u16]) {
        let start = self.trip_stop_time_offsets[trip_id] as usize;
        let end = self.trip_stop_time_offsets[trip_id + 1] as usize;
        (
            &self.arrival_mins[start..end],
            &self.departure_mins[start..end],
        )
    }

    /// Returns outgoing transfers `(to_stops, walk_mins)` from `stop_id`.
    pub fn transfers_from(&self, stop_id: usize) -> (&[u16], &[u8]) {
        let start = self.transfer_offsets[stop_id] as usize;
        let end = self.transfer_offsets[stop_id + 1] as usize;
        (
            &self.transfer_to_stop[start..end],
            &self.transfer_walk_mins[start..end],
        )
    }

    /// Returns incoming transfers `(from_stops, walk_mins)` arriving at `stop_id`.
    pub fn transfers_to(&self, stop_id: usize) -> (&[u16], &[u8]) {
        let start = self.rev_transfer_offsets[stop_id] as usize;
        let end = self.rev_transfer_offsets[stop_id + 1] as usize;
        (
            &self.rev_transfer_from_stop[start..end],
            &self.rev_transfer_walk_mins[start..end],
        )
    }
}
