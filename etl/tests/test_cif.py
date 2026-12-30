"""Tests for National Rail ATOC CIF timetable parsing."""

import argparse
import zipfile
from datetime import date
from pathlib import Path

import polars as pl
import pytest

from commute_etl import cif
from commute_etl.cif import (
    _MSN_EASTING_OFFSET,
    _MSN_NORTHING_OFFSET,
    _handle_rail_timetable,
    _parse_cif_date,
    _parse_msn_grid_coord,
    _parse_msn_records,
    build_rail_stop_times,
    merge_stop_times,
    normalize_station_name,
)
from commute_etl.delays import WINDOW_SATURDAY_LATE
from commute_etl.snapshot import parse_timetable_binary
from commute_etl.timetable import _select_trips, build_timetable
from commute_etl.transxchange import STOP_TIMES_SCHEMA

WEEKDAY = date(2027, 1, 19)  # Tuesday
SATURDAY = date(2027, 1, 23)  # Saturday


def _msn_line(
    name: str,
    tiploc: str,
    crs: str,
    easting: str,
    northing: str,
    *,
    cate: str = "1",
    sub_crs: str | None = None,
) -> str:
    """Build an 82-character ATOC .MSN 'A' station detail record."""
    sub = crs if sub_crs is None else sub_crs
    line = (
        f"A    "
        f"{name:<30}"
        f"{cate:1}"
        f"{tiploc:<7}"
        f"{sub:<3}"
        f"   "
        f"{crs:<3}"
        f"{easting:>5}"
        f" "
        f"{northing:>5}"
        f" 5"
    )
    return f"{line:<82}"


def _bs_line(
    uid: str,
    *,
    tx: str = "N",
    date_from: str = "270101",
    date_to: str = "271231",
    days_run: str = "1111110",
    bank_hol: str = " ",
    status: str = "P",
    category: str = "OO",
    stp: str = "P",
) -> str:
    """Build an 80-character ATOC .MCA BS (Basic Schedule) record."""
    prefix = (
        f"BS{tx:1}{uid:<6}{date_from:6}{date_to:6}{days_run:7}"
        f"{bank_hol:1}{status:1}{category:2}"
    )
    return f"{prefix:<79}{stp:1}"


def _bx_line(atoc_code: str) -> str:
    """Build an 80-character ATOC .MCA BX (Basic Schedule Extra) record."""
    prefix = f"BX         {atoc_code:<2}"
    return f"{prefix:<80}"


def _lo_line(tiploc: str, pub_dep: str, *, work_dep: str | None = None) -> str:
    """Build an 80-character ATOC .MCA LO (Origin) record."""
    work = pub_dep if work_dep is None else work_dep
    prefix = f"LO{tiploc:<7} {work:<5}{pub_dep:<4}"
    return f"{prefix:<80}"


def _li_line(
    tiploc: str,
    pub_arr: str,
    pub_dep: str,
    *,
    work_arr: str = "     ",
    work_dep: str = "     ",
    work_pass: str = "     ",
    activity: str = "",
) -> str:
    """Build an 80-character ATOC .MCA LI (Intermediate) record."""
    prefix = (
        f"LI{tiploc:<7} {work_arr:<5}{work_dep:<5}{work_pass:<5}"
        f"{pub_arr:<4}{pub_dep:<4}{'':9}{activity:<12}"
    )
    return f"{prefix:<80}"


def _lt_line(tiploc: str, pub_arr: str, *, work_arr: str | None = None) -> str:
    """Build an 80-character ATOC .MCA LT (Terminating) record."""
    work = pub_arr if work_arr is None else work_arr
    prefix = f"LT{tiploc:<7} {work:<5}{pub_arr:<4}"
    return f"{prefix:<80}"


def _ti_line(tiploc: str, description: str, crs: str, *, rec: str = "TI") -> str:
    """Build an 80-character ATOC .MCA TI/TA (TIPLOC insert/amend) record."""
    prefix = f"{rec:2}{tiploc:<7}00123456A{description:<26}00000    {crs:<3}"
    return f"{prefix:<80}"


def _td_line(tiploc: str) -> str:
    """Build an 80-character ATOC .MCA TD (TIPLOC delete) record."""
    prefix = f"TD{tiploc:<7}"
    return f"{prefix:<80}"


def _schedule(
    uid: str,
    atoc: str,
    stops: list[str],
    **bs_kwargs: str,
) -> list[str]:
    """Assemble BS + BX + location lines for one schedule."""
    return [_bs_line(uid, **bs_kwargs), _bx_line(atoc), *stops]


def _default_msn_lines() -> list[str]:
    """Return sample .MSN lines covering London commuter belt and Scotland."""
    # Real ATOC .MSN headers place FILE-SPEC= at column index 30.
    header = f"A{' ' * 29}FILE-SPEC=05 1.00 28/12/26 12.00.00   01           VG   99999"
    return [
        header,
        # King's Cross: E=530100, N=183000 -> 15301, 61830 (~51.531, -0.124).
        _msn_line("LONDON KINGS CROSS", "KNGX", "KGX", "15301", "61830"),
        # Subsidiary TIPLOC sharing CRS KGX.
        _msn_line(
            "LONDON KINGS CROSS (SUB)",
            "KNGXSUB",
            "KGX",
            "15303",
            "61830",
            cate="9",
        ),
        # Finsbury Park: E=531400, N=186800.
        _msn_line("FINSBURY PARK", "FINSBPK", "FPK", "15314", "61868"),
        # Hatfield (Herts): E=523200, N=208700.
        _msn_line("HATFIELD (HERTS)", "HATFILD", "HAT", "15232", "62087"),
        # Stevenage: E=523400, N=223900.
        _msn_line("STEVENAGE", "STEVNGE", "SVG", "15234", "62239"),
        # Paddington: E=526600, N=181300.
        _msn_line("LONDON PADDINGTON", "PADTON", "PAD", "15266", "61813"),
        # Farringdon: E=531600, N=181900.
        _msn_line("FARRINGDON", "FRNDNLT", "ZFD", "15316", "61819"),
        # Highbury & Islington: E=531600, N=184600.
        _msn_line("HIGHBURY & ISLINGTON", "HIGHBYA", "HHY", "15316", "61846"),
        # Dalston Junction (no CRS test variant below uses another station).
        _msn_line("DALSTON JUNCTION", "DLSTNJN", "DLJ", "15335", "61846"),
        # Non-CRS station inside commuter belt.
        _msn_line("ST ALBANS DEPOT", "STALBDP", "   ", "15153", "62070"),
        # Edinburgh Waverley (outside London bbox): E=325800, N=673900.
        _msn_line("EDINBURGH", "EDINBUR", "EDB", "13258", "66739"),
        # Manchester Piccadilly (outside London bbox): E=385000, N=397800.
        _msn_line("MANCHESTER PICCADILLY", "MNCRPIC", "MAN", "13850", "63978"),
        # Missing coordinates (00000) should be ignored.
        _msn_line("PARIS NORD", "PARISND", "PNO", "00000", "00000"),
        # Zero offset (10000, 60000) -> OSGB36 (0, 0) should be ignored.
        _msn_line("INVALID ORIGIN", "INVORIG", "INV", "10000", "60000"),
        "Z" + " " * 81,
    ]


def _write_cif_zip(
    path: Path,
    mca_lines: list[str],
    msn_lines: list[str] | None = None,
    *,
    mca_name: str = "ttisf001.MCA",
    msn_name: str = "ttisf001.MSN",
) -> Path:
    """Write a synthetic ATOC CIF zip archive."""
    msn_content = "\n".join(_default_msn_lines() if msn_lines is None else msn_lines)
    mca_content = "\n".join(["HD" + " " * 78, *mca_lines, "ZZ" + " " * 78])
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr("__MACOSX/._ttisf001.MCA", b"junk")
        zf.writestr(mca_name, mca_content + "\n")
        zf.writestr(msn_name, msn_content + "\n")
    return path


def test_normalize_station_name() -> None:
    """Normalise uppercase ATOC names, handling apostrophes and hyphens."""
    assert normalize_station_name("LONDON KINGS CROSS") == "London Kings Cross"
    assert normalize_station_name("KING'S CROSS") == "King's Cross"
    assert normalize_station_name("LONDON ST PANCRAS INTL") == "London St Pancras Intl"
    assert normalize_station_name("HARROW-ON-THE-HILL") == "Harrow-on-the-Hill"
    assert normalize_station_name("HATFIELD (HERTS)") == "Hatfield (Herts)"
    assert normalize_station_name("LONDON BRIDGE (LL)") == "London Bridge (LL)"
    assert normalize_station_name("ELEPHANT & CASTLE") == "Elephant & Castle"
    assert normalize_station_name("BISHOP'S STORTFORD") == "Bishop's Stortford"
    assert normalize_station_name("   ") == ""


def test_parse_msn_grid_coord_and_cif_date() -> None:
    """Decode MSN 100m grid coords, WGS84 stations, and YYMMDD dates."""
    assert _parse_msn_grid_coord("15266", offset=_MSN_EASTING_OFFSET) == 526_600
    assert _parse_msn_grid_coord("13942", offset=_MSN_EASTING_OFFSET) == 394_200
    assert _parse_msn_grid_coord("61813", offset=_MSN_NORTHING_OFFSET) == 181_300
    assert _parse_msn_grid_coord("68058", offset=_MSN_NORTHING_OFFSET) == 805_800
    assert _parse_msn_grid_coord("70100", offset=_MSN_NORTHING_OFFSET) == 1_010_000
    assert _parse_msn_grid_coord("11813", offset=_MSN_NORTHING_OFFSET) is None
    assert _parse_msn_grid_coord("00000", offset=_MSN_EASTING_OFFSET) is None
    assert _parse_msn_grid_coord("00000", offset=_MSN_NORTHING_OFFSET) is None
    assert _parse_msn_grid_coord("     ", offset=_MSN_EASTING_OFFSET) is None

    # Real ATOC .MSN lines verify easting 10000 / northing 60000 offsets, and
    # a FILE-SPEC= header at column index 30 is skipped even with digits in
    # the coordinate columns.
    tiploc_map, _ = _parse_msn_records(
        [
            f"A{' ' * 29}FILE-SPEC=05 1.00     15266 61813 5",
            "A    LONDON PADDINGTON             3PADTON PAD   PAD15266 6181315",
            "A    ABERDEEN                      2ABRDEENABD   ABD13942 68058 5",
        ]
    )
    assert set(tiploc_map) == {"PADTON", "ABRDEEN"}
    assert tiploc_map["PADTON"].lat == pytest.approx(51.5164, abs=0.0005)
    assert tiploc_map["PADTON"].lon == pytest.approx(-0.1768, abs=0.0005)
    assert tiploc_map["ABRDEEN"].lat == pytest.approx(57.1431, abs=0.0005)
    assert tiploc_map["ABRDEEN"].lon == pytest.approx(-2.0975, abs=0.0005)

    assert _parse_cif_date("270119") == date(2027, 1, 19)
    assert _parse_cif_date("691231") == date(2069, 12, 31)
    assert _parse_cif_date("700101") == date(1970, 1, 1)
    assert _parse_cif_date("991231") == date(1999, 12, 31)
    assert _parse_cif_date("999999") is None
    assert _parse_cif_date("      ") is None


def test_build_rail_stop_times_parses_zip_modes_and_coords(tmp_path: Path) -> None:
    """Parse a zip archive into STOP_TIMES_SCHEMA with modes and WGS84."""
    mca = [
        *_schedule(
            "G10001",
            "GN",
            [
                _lo_line("HATFILD", "0800"),
                _li_line("FINSBPK", "0818", "0819"),
                _lt_line("KNGX", "0825"),
            ],
        ),
        *_schedule(
            "E20001",
            "XR",
            [
                _lo_line("PADTON", "0810"),
                _lt_line("FRNDNLT", "0820"),
            ],
        ),
        *_schedule(
            "O30001",
            "LO",
            [
                _lo_line("HIGHBYA", "0815"),
                _lt_line("DLSTNJN", "0820"),
            ],
        ),
        # Unknown TOC code falls back to the 2-letter code with National Rail.
        *_schedule(
            "Z40001",
            "ZZ",
            [
                _lo_line("STEVNGE", "0830"),
                _lt_line("STALBDP", "0845"),
            ],
        ),
    ]
    archive = _write_cif_zip(
        tmp_path / "cif.zip",
        mca,
        mca_name="nested/data.mca",
        msn_name="nested/stations.msn",
    )

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)

    assert df.schema == pl.Schema(STOP_TIMES_SCHEMA)
    wd = df.filter(pl.col("service_day") == "weekday")
    assert set(wd.select("trip_id", "line", "mode").unique().rows()) == {
        ("cif:G10001", "Great Northern", "National Rail"),
        ("cif:E20001", "Elizabeth", "Elizabeth"),
        ("cif:O30001", "Overground", "Overground"),
        ("cif:Z40001", "ZZ", "National Rail"),
    }

    gn = wd.filter(pl.col("trip_id") == "cif:G10001")
    assert gn.select(
        "stop_sequence", "station_id", "station_name", "arrival_mins", "departure_mins"
    ).rows() == [
        (0, "crs:HAT", "Hatfield (Herts)", 480, 480),
        (1, "crs:FPK", "Finsbury Park", 498, 499),
        (2, "crs:KGX", "London Kings Cross", 505, 505),
    ]
    # King's Cross WGS84 should sit near 51.531 N, -0.123 W.
    assert gn["lat"][2] == pytest.approx(51.531, abs=0.005)
    assert gn["lon"][2] == pytest.approx(-0.123, abs=0.005)

    # Non-CRS station uses tiploc:<TIPLOC>.
    zz = wd.filter(pl.col("trip_id") == "cif:Z40001")
    assert zz["station_id"].to_list() == ["crs:SVG", "tiploc:STALBDP"]


def test_crs_grouping_and_ti_ta_fallback(tmp_path: Path) -> None:
    """Group multiple TIPLOCs under one CRS and resolve TI/TA CRS links."""
    mca = [
        _ti_line("KNGXHL", "LONDON KINGS CROSS HL", "KGX", rec="TI"),
        _ti_line("KNGXHL", "LONDON KINGS CROSS HIGH", "KGX", rec="TA"),
        _ti_line("NOCOORD", "UNMAPPED JUNCTION", "XXX", rec="TI"),
        *_schedule(
            "G10002",
            "GN",
            [
                _lo_line("HATFILD", "0800"),
                # Unmapped TIPLOC without MSN coordinates is skipped cleanly.
                _li_line("NOCOORD", "0810", "0810"),
                # Subsidiary MSN TIPLOC and TI/TA TIPLOC collapse to crs:KGX.
                _li_line("KNGXSUB", "0824", "0824"),
                _lt_line("KNGXHL", "0825"),
            ],
        ),
    ]
    archive = _write_cif_zip(tmp_path / "cif.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    wd = df.filter(pl.col("service_day") == "weekday")
    assert wd.select(
        "stop_sequence", "station_id", "station_name", "arrival_mins", "departure_mins"
    ).rows() == [
        (0, "crs:HAT", "Hatfield (Herts)", 480, 480),
        # Consecutive crs:KGX calls merge: earliest arrival, latest departure.
        (1, "crs:KGX", "London Kings Cross", 504, 505),
    ]


def test_td_removes_earlier_ti_crs_fallback(tmp_path: Path) -> None:
    """Remove an earlier TI CRS fallback when a TD record deletes the TIPLOC."""
    mca = [
        _ti_line("KNGXDEL", "LONDON KINGS CROSS DEL", "KGX", rec="TI"),
        *_schedule(
            "G10003",
            "GN",
            [
                _lo_line("HATFILD", "0800"),
                _lt_line("KNGXDEL", "0825"),
            ],
        ),
        _td_line("KNGXDEL"),
        *_schedule(
            "G10004",
            "GN",
            [
                _lo_line("HATFILD", "0900"),
                _li_line("KNGXDEL", "0915", "0916"),
                _lt_line("FINSBPK", "0925"),
            ],
        ),
    ]
    archive = _write_cif_zip(tmp_path / "td.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    wd = df.filter(pl.col("service_day") == "weekday")

    before_td = wd.filter(pl.col("trip_id") == "cif:G10003")
    assert before_td["station_id"].to_list() == ["crs:HAT", "crs:KGX"]

    after_td = wd.filter(pl.col("trip_id") == "cif:G10004")
    assert after_td["station_id"].to_list() == ["crs:HAT", "crs:FPK"]


def test_stp_precedence_all_four_indicators(tmp_path: Path) -> None:
    """Apply ATOC STP precedence for P, P+O, P+C, P+O+C, and N."""
    mca = [
        # 1. P only -> runs as scheduled.
        *_schedule(
            "UID00P",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            stp="P",
        ),
        # 2. P + O (with O appearing BEFORE P in file) -> O overrides P.
        *_schedule(
            "UID0PO",
            "GN",
            [_lo_line("HATFILD", "0805"), _lt_line("KNGX", "0835")],
            stp="O",
        ),
        *_schedule(
            "UID0PO",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            stp="P",
        ),
        # 3. P + C (with blank status/category on C, C only cancels Saturday).
        _bs_line(
            "UID0PC",
            days_run="0000010",
            status=" ",
            category="  ",
            stp="C",
        ),
        *_schedule(
            "UID0PC",
            "GN",
            [_lo_line("HATFILD", "0810"), _lt_line("KNGX", "0835")],
            stp="P",
        ),
        # 4. P + O + C -> cancelled on both days.
        *_schedule(
            "UIDPOC",
            "GN",
            [_lo_line("HATFILD", "0820"), _lt_line("KNGX", "0845")],
            stp="P",
        ),
        *_schedule(
            "UIDPOC",
            "GN",
            [_lo_line("HATFILD", "0822"), _lt_line("KNGX", "0847")],
            stp="O",
        ),
        _bs_line("UIDPOC", days_run="1111110", stp="C"),
        # 5. N only -> runs independently.
        *_schedule(
            "UID00N",
            "TL",
            [_lo_line("STEVNGE", "0815"), _lt_line("FRNDNLT", "0850")],
            stp="N",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "stp.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)

    wd_trips = {
        uid: (dep, arr)
        for uid, dep, arr in (
            df.filter(pl.col("service_day") == "weekday")
            .group_by("trip_id")
            .agg(pl.col("departure_mins").min(), pl.col("arrival_mins").max())
            .rows()
        )
    }
    sat_trips = {
        uid: (dep, arr)
        for uid, dep, arr in (
            df.filter(pl.col("service_day") == "saturday")
            .group_by("trip_id")
            .agg(pl.col("departure_mins").min(), pl.col("arrival_mins").max())
            .rows()
        )
    }

    assert wd_trips == {
        "cif:UID00P": (480, 505),
        "cif:UID0PO": (485, 515),  # Overlay time (08:05 -> 08:35).
        "cif:UID0PC": (490, 515),  # Not cancelled on weekday.
        "cif:UID00N": (495, 530),
    }
    assert sat_trips == {
        "cif:UID00P": (480, 505),
        "cif:UID0PO": (485, 515),
        # cif:UID0PC cancelled on Saturday, cif:UIDPOC cancelled on both days.
        "cif:UID00N": (495, 530),
    }


def test_filtered_stp_overlays_suppress_permanent_schedule(tmp_path: Path) -> None:
    """Suppress P schedules when an O overlay is filtered out or outside bbox."""
    mca = [
        # Baseline service so both days stay non-empty.
        *_schedule(
            "BASE01",
            "GN",
            [_lo_line("HATFILD", "0730"), _lt_line("KNGX", "0755")],
            stp="P",
        ),
        # SHORT1: P runs inside bbox; Saturday O short-turns outside bbox (<2
        # stops in bbox), so P must be suppressed on Saturday.
        *_schedule(
            "SHORT1",
            "GR",
            [_lo_line("STEVNGE", "0800"), _lt_line("KNGX", "0825")],
            stp="P",
        ),
        *_schedule(
            "SHORT1",
            "GR",
            [_lo_line("EDINBUR", "0600"), _lt_line("MNCRPIC", "0900")],
            days_run="0000010",
            stp="O",
        ),
        # BUSOV1: P runs inside bbox; Saturday O is a rail replacement bus
        # (status='B', category='BS'), so P must be suppressed on Saturday.
        *_schedule(
            "BUSOV1",
            "GN",
            [_lo_line("HATFILD", "0810"), _lt_line("KNGX", "0835")],
            stp="P",
        ),
        *_schedule(
            "BUSOV1",
            "GN",
            [_lo_line("HATFILD", "0815"), _lt_line("KNGX", "0850")],
            days_run="0000010",
            status="B",
            category="BS",
            stp="O",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "overlay_suppress.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)

    wd_ids = set(df.filter(pl.col("service_day") == "weekday")["trip_id"].unique())
    sat_ids = set(df.filter(pl.col("service_day") == "saturday")["trip_id"].unique())

    assert wd_ids == {"cif:BASE01", "cif:SHORT1", "cif:BUSOV1"}
    assert sat_ids == {"cif:BASE01"}


def test_stp_new_trip_id_disambiguation(tmp_path: Path) -> None:
    """Disambiguate STP N trip IDs when sharing a UID with P or other N runs."""
    mca = [
        # P + single N on the same UID -> cif:<uid> and cif:<uid>:N.
        *_schedule(
            "UIDPN1",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            stp="P",
        ),
        *_schedule(
            "UIDPN1",
            "GN",
            [_lo_line("HATFILD", "0900"), _lt_line("KNGX", "0925")],
            stp="N",
        ),
        # Multiple N schedules sharing one UID -> cif:<uid>:N1, cif:<uid>:N2.
        *_schedule(
            "UIDNN1",
            "TL",
            [_lo_line("STEVNGE", "1000"), _lt_line("FRNDNLT", "1035")],
            stp="N",
        ),
        *_schedule(
            "UIDNN1",
            "TL",
            [_lo_line("STEVNGE", "1100"), _lt_line("FRNDNLT", "1135")],
            stp="N",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "stp_new.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    wd_trips = {
        uid: (dep, arr)
        for uid, dep, arr in (
            df.filter(pl.col("service_day") == "weekday")
            .group_by("trip_id")
            .agg(pl.col("departure_mins").min(), pl.col("arrival_mins").max())
            .rows()
        )
    }

    assert wd_trips == {
        "cif:UIDPN1": (480, 505),
        "cif:UIDPN1:N": (540, 565),
        "cif:UIDNN1:N1": (600, 635),
        "cif:UIDNN1:N2": (660, 695),
    }


def test_overlapping_stp_overlay_tie_breaking(tmp_path: Path) -> None:
    """Prefer narrower-span STP overlays, then later-appearing ties."""
    mca = [
        # (a) Narrower-span O appears BEFORE wider-span O -> narrower wins.
        *_schedule(
            "OVSPAN",
            "GN",
            [_lo_line("HATFILD", "0805"), _lt_line("KNGX", "0830")],
            date_from="270118",
            date_to="270124",
            stp="O",
        ),
        *_schedule(
            "OVSPAN",
            "GN",
            [_lo_line("HATFILD", "0815"), _lt_line("KNGX", "0840")],
            date_from="270101",
            date_to="271231",
            stp="O",
        ),
        # (b) Equal-span O tie -> later-appearing O wins.
        *_schedule(
            "OVTIES",
            "GN",
            [_lo_line("HATFILD", "0905"), _lt_line("KNGX", "0930")],
            date_from="270118",
            date_to="270124",
            stp="O",
        ),
        *_schedule(
            "OVTIES",
            "GN",
            [_lo_line("HATFILD", "0915"), _lt_line("KNGX", "0940")],
            date_from="270118",
            date_to="270124",
            stp="O",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "stp_tie.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    wd_trips = {
        uid: (dep, arr)
        for uid, dep, arr in (
            df.filter(pl.col("service_day") == "weekday")
            .group_by("trip_id")
            .agg(pl.col("departure_mins").min(), pl.col("arrival_mins").max())
            .rows()
        )
    }
    sat_trips = {
        uid: (dep, arr)
        for uid, dep, arr in (
            df.filter(pl.col("service_day") == "saturday")
            .group_by("trip_id")
            .agg(pl.col("departure_mins").min(), pl.col("arrival_mins").max())
            .rows()
        )
    }

    expected = {
        "cif:OVSPAN": (485, 510),
        "cif:OVTIES": (555, 580),
    }
    assert wd_trips == expected
    assert sat_trips == expected


def test_handle_rail_timetable_validates_merge_path_before_parsing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Reject missing or directory --merge-with before parsing CIF."""

    def _fail_if_called(*args: object, **kwargs: object) -> pl.DataFrame:
        raise AssertionError("build_rail_stop_times should not be called")

    monkeypatch.setattr(cif, "build_rail_stop_times", _fail_if_called)

    archive = tmp_path / "unused.zip"
    out_path = tmp_path / "out.parquet"

    missing_args = argparse.Namespace(
        archive=archive,
        gtfs=False,
        msn=None,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        out=out_path,
        merge_with=tmp_path / "missing.parquet",
        no_bbox=False,
    )
    assert _handle_rail_timetable(missing_args) == 2
    assert "Merge file does not exist" in capsys.readouterr().err

    dir_path = tmp_path / "merge_dir"
    dir_path.mkdir()
    dir_args = argparse.Namespace(
        archive=archive,
        gtfs=False,
        msn=None,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        out=out_path,
        merge_with=dir_path,
        no_bbox=False,
    )
    assert _handle_rail_timetable(dir_args) == 2
    assert "Expected a Parquet file for --merge-with" in capsys.readouterr().err


def test_filters_non_passenger_deleted_and_intermediate_rules(tmp_path: Path) -> None:
    """Filter deletes/freight/ECS/buses and handle pass/pick-up/set-down."""
    mca = [
        # Valid passenger train with pass-only, pick-up-only, set-down-only,
        # CR Change En Route, bank_holiday_running='X', and working fallback.
        _bs_line("KEEP01", bank_hol="X", status="1", category="XX", stp="P"),
        _bx_line("GN"),
        _lo_line("STEVNGE", "0000", work_dep="0745"),  # Working fallback.
        _li_line("HATFILD", "0000", "0800"),  # Pick-up only.
        "CR" + " " * 78,  # Change En Route must not break schedule parsing.
        _li_line("STALBDP", "0000", "0000", work_pass="0810 "),  # Pass-only.
        _li_line("FINSBPK", "0818", "    "),  # Set-down only.
        _lt_line("KNGX", "    ", work_arr="0825"),  # Working fallback.
        # Transaction type D (delete) -> skipped.
        _bs_line("DEL001", tx="D"),
        # Freight status F -> skipped.
        *_schedule(
            "FRT001",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            status="F",
        ),
        # Bus status B -> skipped.
        *_schedule(
            "BUS001",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            status="B",
            category="BS",
        ),
        # Empty Coaching Stock EE -> skipped.
        *_schedule(
            "ECS001",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            category="EE",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "filter.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    wd = df.filter(pl.col("service_day") == "weekday")
    assert wd["trip_id"].unique().to_list() == ["cif:KEEP01"]
    assert wd.select(
        "stop_sequence", "station_id", "arrival_mins", "departure_mins"
    ).rows() == [
        (0, "crs:SVG", 465, 465),
        (1, "crs:HAT", 480, 480),
        (2, "crs:FPK", 498, 498),
        (3, "crs:KGX", 505, 505),
    ]


def test_midnight_rollover_and_max_stop_time_cap(tmp_path: Path) -> None:
    """Roll times past midnight by +1440 and skip stops beyond 28:00 (1680)."""
    mca = [
        # Weekday baseline so both days have services.
        *_schedule(
            "WD0001",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            days_run="1111100",
        ),
        # Late Saturday train crossing midnight (23:45 -> 00:20 = 1460) and
        # dwelling across midnight on a second trip.
        *_schedule(
            "SAT001",
            "GN",
            [
                _lo_line("KNGX", "2345"),
                _li_line("FINSBPK", "2358", "0002"),
                _li_line("HATFILD", "0020", "0021"),
                _lt_line("STEVNGE", "0405"),  # 1685 > 1680 -> skipped.
            ],
            days_run="0000010",
        ),
        # Train departing outside bbox before midnight and calling inside bbox
        # after midnight keeps post-midnight minute offsets.
        *_schedule(
            "SAT002",
            "GR",
            [
                _lo_line("EDINBUR", "2330"),
                _li_line("STEVNGE", "0015", "0016"),
                _lt_line("KNGX", "0040"),
            ],
            days_run="0000010",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "midnight.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)

    sat1 = df.filter(
        (pl.col("service_day") == "saturday") & (pl.col("trip_id") == "cif:SAT001")
    )
    assert sat1.select("station_id", "arrival_mins", "departure_mins").rows() == [
        ("crs:KGX", 1425, 1425),
        ("crs:FPK", 1438, 1442),
        ("crs:HAT", 1460, 1461),
    ]

    sat2 = df.filter(
        (pl.col("service_day") == "saturday") & (pl.col("trip_id") == "cif:SAT002")
    )
    assert sat2.select("station_id", "arrival_mins", "departure_mins").rows() == [
        ("crs:SVG", 1455, 1456),
        ("crs:KGX", 1480, 1480),
    ]


def test_saturday_night_post_midnight_sunday_departures(tmp_path: Path) -> None:
    """Emit early-Sunday departures on Saturday night with independent STP."""
    mca = [
        # Weekday baseline so both required days have services.
        *_schedule(
            "WD0001",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            days_run="1111100",
        ),
        # Sunday 00:15 departure -> emitted on saturday at 1455..1480 and
        # selected into WINDOW_SATURDAY_LATE.
        *_schedule(
            "SUN015",
            "TL",
            [_lo_line("FRNDNLT", "0015"), _lt_line("HATFILD", "0040")],
            days_run="0000001",
        ),
        # Daytime Sunday 09:00 departure -> exceeds MAX_STOP_TIME_MINS (1680).
        *_schedule(
            "SUN090",
            "TL",
            [_lo_line("FRNDNLT", "0900"), _lt_line("HATFILD", "0925")],
            days_run="0000001",
        ),
        # Shared UID running Saturday 23:30 and Sunday 00:15, with a Sunday-
        # only STP C cancellation that must leave Saturday 23:30 intact.
        *_schedule(
            "SHARED",
            "GN",
            [_lo_line("KNGX", "2330"), _lt_line("HATFILD", "2355")],
            days_run="0000010",
            stp="P",
        ),
        *_schedule(
            "SHARED",
            "GN",
            [_lo_line("KNGX", "0015"), _lt_line("HATFILD", "0040")],
            days_run="0000001",
            stp="P",
        ),
        _bs_line(
            "SHARED",
            days_run="0000001",
            status=" ",
            category="  ",
            stp="C",
        ),
        # Shared UID running on both Saturday and early Sunday with no cancel
        # must keep distinct trip IDs without colliding.
        *_schedule(
            "DUAL01",
            "LO",
            [_lo_line("HIGHBYA", "0020"), _lt_line("DLSTNJN", "0025")],
            days_run="0000011",
            stp="P",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "sat_next.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    sat = df.filter(pl.col("service_day") == "saturday")

    assert set(sat["trip_id"].unique().to_list()) == {
        "cif:SUN015:next",
        "cif:SHARED",
        "cif:DUAL01",
        "cif:DUAL01:next",
    }

    sun015 = sat.filter(pl.col("trip_id") == "cif:SUN015:next")
    assert sun015.select("station_id", "arrival_mins", "departure_mins").rows() == [
        ("crs:ZFD", 1455, 1455),
        ("crs:HAT", 1480, 1480),
    ]

    # Verify Sunday 00:15 enters WINDOW_SATURDAY_LATE in build_timetable.
    selected = _select_trips(sun015)
    assert selected["window_mask"].unique().to_list() == [WINDOW_SATURDAY_LATE]
    payload, _ = build_timetable(sun015)
    header = parse_timetable_binary(payload)
    assert header.num_trips == 1

    # Verify Saturday 23:30 survived the Sunday-only cancellation.
    shared = sat.filter(pl.col("trip_id") == "cif:SHARED")
    assert shared.select("station_id", "arrival_mins", "departure_mins").rows() == [
        ("crs:KGX", 1410, 1410),
        ("crs:HAT", 1435, 1435),
    ]

    # Verify same-UID Saturday 00:20 and early-Sunday 00:20 (+1440) coexist.
    dual_sat = sat.filter(pl.col("trip_id") == "cif:DUAL01")
    dual_next = sat.filter(pl.col("trip_id") == "cif:DUAL01:next")
    assert dual_sat["departure_mins"].to_list() == [20, 25]
    assert dual_next["departure_mins"].to_list() == [1460, 1465]


def test_genuine_midnight_intermediate_call_is_retained(tmp_path: Path) -> None:
    """Keep genuine 00:00 LI calls while still skipping pass-only 0000 rows."""
    mca = [
        *_schedule(
            "WD0002",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            days_run="1111100",
        ),
        *_schedule(
            "SATMID",
            "GN",
            [
                _lo_line("KNGX", "2350"),
                # Genuine 00:00 passenger call (working 2359H/0000, activity T).
                _li_line(
                    "FINSBPK",
                    "0000",
                    "0000",
                    work_arr="2359H",
                    work_dep="0000 ",
                    activity="T",
                ),
                # Pass-only 0000 row at midnight -> must stay skipped.
                _li_line(
                    "STALBDP",
                    "0000",
                    "0000",
                    work_pass="0005 ",
                ),
                # Operational (non-passenger) stop at midnight -> skipped.
                _li_line(
                    "STEVNGE",
                    "0000",
                    "0000",
                    work_arr="2359H",
                    work_dep="0000 ",
                    activity="OP",
                ),
                _lt_line("HATFILD", "0020"),
            ],
            days_run="0000010",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "midnight_li.zip", mca)

    df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    sat = df.filter(
        (pl.col("service_day") == "saturday") & (pl.col("trip_id") == "cif:SATMID")
    )
    assert sat.select("station_id", "arrival_mins", "departure_mins").rows() == [
        ("crs:KGX", 1430, 1430),
        ("crs:FPK", 1440, 1440),
        ("crs:HAT", 1460, 1460),
    ]


def test_bbox_filtering_and_disable(tmp_path: Path) -> None:
    """Prune out-of-box trains by default and keep them when bbox=None."""
    mca = [
        # Fully outside London bbox.
        *_schedule(
            "OUT001",
            "XC",
            [_lo_line("EDINBUR", "0800"), _lt_line("MNCRPIC", "1100")],
        ),
        # Only 1 stop inside bbox -> pruned when bbox is active.
        *_schedule(
            "ONE001",
            "GR",
            [_lo_line("EDINBUR", "0700"), _lt_line("KNGX", "1130")],
        ),
        # 2 stops inside bbox -> trimmed to in-box stops.
        *_schedule(
            "TWO001",
            "GR",
            [
                _lo_line("EDINBUR", "0700"),
                _li_line("STEVNGE", "1100", "1101"),
                _lt_line("KNGX", "1125"),
            ],
        ),
    ]
    archive = _write_cif_zip(tmp_path / "bbox.zip", mca)

    filtered = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    wd_filtered = filtered.filter(pl.col("service_day") == "weekday")
    assert wd_filtered["trip_id"].unique().to_list() == ["cif:TWO001"]
    assert wd_filtered["station_id"].to_list() == ["crs:SVG", "crs:KGX"]

    full = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY, bbox=None)
    wd_full = full.filter(pl.col("service_day") == "weekday")
    assert set(wd_full["trip_id"].unique().to_list()) == {
        "cif:OUT001",
        "cif:ONE001",
        "cif:TWO001",
    }


def test_loose_mca_with_explicit_and_sibling_msn(tmp_path: Path) -> None:
    """Support loose .MCA with sibling .MSN or explicit --msn."""
    mca_path = tmp_path / "sample.MCA"
    msn_path = tmp_path / "sample.msn"
    mca_lines = _schedule(
        "G10010",
        "GN",
        [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
    )
    mca_path.write_text("\n".join(mca_lines) + "\n", encoding="latin-1")
    msn_path.write_text("\n".join(_default_msn_lines()) + "\n", encoding="latin-1")

    # Auto-discovered sibling .msn.
    df_auto = build_rail_stop_times(mca_path, weekday=WEEKDAY, saturday=SATURDAY)
    assert df_auto.height == 4

    # Explicit --msn from another directory.
    other_msn = tmp_path / "custom" / "stations.MSN"
    other_msn.parent.mkdir()
    other_msn.write_text(msn_path.read_text(encoding="latin-1"), encoding="latin-1")
    msn_path.unlink()

    with pytest.raises(
        ValueError,
        match=r"No \.MSN station file found.*pass an explicit \.MSN file",
    ):
        build_rail_stop_times(mca_path, weekday=WEEKDAY, saturday=SATURDAY)

    df_explicit = build_rail_stop_times(
        mca_path, weekday=WEEKDAY, saturday=SATURDAY, msn=other_msn
    )
    assert df_explicit.equals(df_auto)


def test_error_handling_for_invalid_inputs(tmp_path: Path) -> None:
    """Reject corrupt zips, missing members, bad dates, and empty days."""
    corrupt = tmp_path / "corrupt.zip"
    corrupt.write_bytes(b"not a zip")
    with pytest.raises(zipfile.BadZipFile):
        build_rail_stop_times(corrupt, weekday=WEEKDAY, saturday=SATURDAY)

    no_mca = tmp_path / "no_mca.zip"
    with zipfile.ZipFile(no_mca, "w") as zf:
        zf.writestr("stations.MSN", "\n".join(_default_msn_lines()))
    with pytest.raises(ValueError, match="No .MCA file found"):
        build_rail_stop_times(no_mca, weekday=WEEKDAY, saturday=SATURDAY)

    no_msn = tmp_path / "no_msn.zip"
    with zipfile.ZipFile(no_msn, "w") as zf:
        zf.writestr("sched.MCA", "HD" + " " * 78 + "\n")
    with pytest.raises(ValueError, match="No .MSN file found"):
        build_rail_stop_times(no_msn, weekday=WEEKDAY, saturday=SATURDAY)

    valid = _write_cif_zip(
        tmp_path / "wd_only.zip",
        _schedule(
            "WD1",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
            days_run="1111100",
        ),
    )
    with pytest.raises(ValueError, match="is not a Monday to Friday"):
        build_rail_stop_times(valid, weekday=SATURDAY, saturday=SATURDAY)
    with pytest.raises(ValueError, match="is not a Saturday"):
        build_rail_stop_times(valid, weekday=WEEKDAY, saturday=WEEKDAY)
    with pytest.raises(
        ValueError, match=f"No National Rail services run on {SATURDAY}"
    ):
        build_rail_stop_times(valid, weekday=WEEKDAY, saturday=SATURDAY)


def test_merge_stop_times_and_end_to_end_build_timetable(tmp_path: Path) -> None:
    """Merge CIF and TfL stop times and compile LCMT v1 timetable.bin."""
    mca = [
        *_schedule(
            "GN0001",
            "GN",
            [_lo_line("HATFILD", "0800"), _lt_line("KNGX", "0825")],
        ),
        *_schedule(
            "XR0001",
            "XR",
            [_lo_line("PADTON", "0810"), _lt_line("FRNDNLT", "0820")],
        ),
        *_schedule(
            "LO0001",
            "LO",
            [_lo_line("HIGHBYA", "0815"), _lt_line("DLSTNJN", "0820")],
        ),
        # Late Saturday train crossing midnight inside the Saturday window.
        *_schedule(
            "GNLATE",
            "GN",
            [_lo_line("KNGX", "2345"), _lt_line("HATFILD", "0020")],
            days_run="0000010",
        ),
    ]
    archive = _write_cif_zip(tmp_path / "full.zip", mca)
    rail_df = build_rail_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)

    # Create a synthetic TfL Tube + DLR stop_times DataFrame to merge.
    tfl_df = pl.DataFrame(
        [
            (
                "weekday",
                "VJ_VIC_1",
                "Victoria",
                "tube",
                0,
                "940GZZLUKSX",
                "King's Cross St. Pancras",
                51.5308,
                -0.1238,
                490,
                490,
            ),
            (
                "weekday",
                "VJ_VIC_1",
                "Victoria",
                "tube",
                1,
                "940GZZLUOXC",
                "Oxford Circus",
                51.5152,
                -0.1419,
                497,
                497,
            ),
            (
                "weekday",
                "VJ_DLR_1",
                "DLR",
                "dlr",
                0,
                "940GZZDLBNK",
                "Bank DLR",
                51.5133,
                -0.0886,
                500,
                500,
            ),
            (
                "weekday",
                "VJ_DLR_1",
                "DLR",
                "dlr",
                1,
                "940GZZDLCAN",
                "Canary Wharf DLR",
                51.5051,
                -0.0209,
                510,
                510,
            ),
        ],
        schema=STOP_TIMES_SCHEMA,
        orient="row",
    )

    merged = merge_stop_times(tfl_df, rail_df)
    assert merged.schema == pl.Schema(STOP_TIMES_SCHEMA)
    assert merged.height == tfl_df.height + rail_df.height

    # Reject incompatible schema and duplicate trips on merge.
    with pytest.raises(ValueError, match="STOP_TIMES_SCHEMA"):
        merge_stop_times(tfl_df.drop("mode"), rail_df)
    with pytest.raises(ValueError, match="Duplicate \\(service_day, trip_id\\)"):
        merge_stop_times(rail_df, rail_df)

    # Plug directly into build_timetable and validate the LCMT v1 binary!
    payload, stations = build_timetable(merged)
    header = parse_timetable_binary(payload)

    assert payload[:4] == b"LCMT"
    # All five modes: Tube (0), Elizabeth (1), Overground (2), DLR (3), NR (4).
    assert header.route_modes == (0, 1, 2, 3, 4)
    assert header.num_trips == 6
    assert header.num_routes == 6
    assert stations.height == 10
    assert b"Great Northern to London Kings Cross" in payload
    assert b"Elizabeth line to Farringdon" in payload
    assert b"Overground to Dalston Junction" in payload
    assert b"Victoria line to Oxford Circus" in payload
    assert b"DLR to Canary Wharf DLR" in payload
