"""Tests for TfL TransXChange timetable conversion."""

import io
import zipfile
from datetime import date
from pathlib import Path

import polars as pl
import pytest

from commute_etl import cli
from commute_etl.transxchange import (
    STOP_TIMES_SCHEMA,
    _parse_duration_s,
    _station_id,
    build_tfl_stop_times,
)

WEEKDAY = date(2027, 1, 19)
SATURDAY = date(2027, 1, 23)

_ALL_WEEK = (
    "<RegularDayType><DaysOfWeek><MondayToSunday/></DaysOfWeek></RegularDayType>"
)
_WEEKDAYS_ONLY = (
    "<RegularDayType><DaysOfWeek><MondayToFriday/></DaysOfWeek></RegularDayType>"
)
_VICTORIA_STOPS = (
    ("9400ZZLUOXC5", "Oxford Circus Station", 529000, 181200),
    ("9400ZZLUGPK3", "Green Park Underground Station", 528900, 180300),
    ("9400ZZLUVIC4", "Victoria", 528900, 179100),
)


def _journey(code: str, departure: str, extra: str = "") -> str:
    """Build a VehicleJourney element."""
    return (
        f"<VehicleJourney>{extra}<VehicleJourneyCode>{code}</VehicleJourneyCode>"
        "<JourneyPatternRef>JP_{code}</JourneyPatternRef>"
        f"<DepartureTime>{departure}</DepartureTime></VehicleJourney>"
    )


def _document(
    *,
    code: str = "1-VIC",
    line: str = "Victoria",
    journeys: str | None = None,
    stops: tuple[tuple[str, str, int, int], ...] = _VICTORIA_STOPS,
    profile: str = _ALL_WEEK,
    start: str = "2027-01-01",
    end: str = "2027-12-31",
    middle_to: str = "",
) -> str:
    """Build a one-pattern document calling at three platforms.

    Both run times are 90 seconds, with middle_to added to the To
    element of the middle stop.
    """
    if journeys is None:
        journeys = _journey("VJ1", "08:00:00")
    points = "".join(
        f"<StopPoint><AtcoCode>{stop}</AtcoCode>"
        f"<Descriptor><CommonName>{name.replace('&', '&amp;')}</CommonName>"
        f"</Descriptor><Place><Location><Easting>{x}</Easting>"
        f"<Northing>{y}</Northing></Location></Place></StopPoint>"
        for stop, name, x, y in stops
    )
    a, b, c = (stop[0] for stop in stops)
    return f"""<?xml version="1.0" encoding="utf-8"?>
<TransXChange xmlns="http://www.transxchange.org.uk/">
<StopPoints>{points}</StopPoints>
<JourneyPatternSections><JourneyPatternSection id="S1">
<JourneyPatternTimingLink><From><StopPointRef>{a}</StopPointRef></From>
<To>{middle_to}<StopPointRef>{b}</StopPointRef></To>
<RunTime>PT1M30S</RunTime></JourneyPatternTimingLink>
<JourneyPatternTimingLink><From><StopPointRef>{b}</StopPointRef></From>
<To><StopPointRef>{c}</StopPointRef></To><RunTime>PT1M30S</RunTime>
</JourneyPatternTimingLink></JourneyPatternSection></JourneyPatternSections>
<Services><Service><ServiceCode>{code}</ServiceCode>
<Lines><Line><LineName>{line.replace("&", "&amp;")}</LineName></Line></Lines>
<OperatingPeriod><StartDate>{start}</StartDate><EndDate>{end}</EndDate>
</OperatingPeriod><OperatingProfile>{profile}</OperatingProfile>
<StandardService><JourneyPattern id="JP_{code}">
<JourneyPatternSectionRefs>S1</JourneyPatternSectionRefs></JourneyPattern>
</StandardService></Service></Services>
<VehicleJourneys>{journeys.replace("{code}", code)}</VehicleJourneys>
</TransXChange>"""


def _archive(tmp_path: Path, *documents: str) -> Path:
    """Write documents to a nested archive laid out like TfL's."""
    rail = io.BytesIO()
    with zipfile.ZipFile(rail, "w") as inner:
        for index, document in enumerate(documents):
            inner.writestr(f"tfl_1-DOC-_-y05-{index}.xml", document)
        inner.writestr("tfl_63-TRM-_-y05-1.xml", "<not-a-tube-or-dlr-file")
    path = tmp_path / "timetables.zip"
    with zipfile.ZipFile(path, "w") as outer:
        outer.writestr("BUS FULL.zip", b"ignored")
        outer.writestr("LULDLRTRAMRIVERCABLE FULL 24122026.zip", rail.getvalue())
    return path


def _build(tmp_path: Path, *documents: str) -> pl.DataFrame:
    """Convert documents for the default weekday and Saturday."""
    return build_tfl_stop_times(
        _archive(tmp_path, *documents), weekday=WEEKDAY, saturday=SATURDAY
    )


def _trips(df: pl.DataFrame, service_day: str) -> list[str]:
    """List the trips that run on a service day."""
    return (
        df.filter(pl.col("service_day") == service_day)["trip_id"]
        .unique()
        .sort()
        .to_list()
    )


def test_build_converts_trips_to_stop_times(tmp_path: Path) -> None:
    """Add run times without rounding each link, and clean station names."""
    df = _build(tmp_path, _document())

    assert df.schema == pl.Schema(STOP_TIMES_SCHEMA)
    weekday = df.filter(pl.col("service_day") == "weekday")
    assert weekday.select(
        "trip_id", "line", "mode", "stop_sequence", "station_id", "station_name"
    ).rows() == [
        ("VJ1", "Victoria", "tube", 0, "940GZZLUOXC", "Oxford Circus"),
        ("VJ1", "Victoria", "tube", 1, "940GZZLUGPK", "Green Park"),
        ("VJ1", "Victoria", "tube", 2, "940GZZLUVIC", "Victoria"),
    ]
    assert weekday["arrival_mins"].to_list() == [480, 481, 483]
    assert _trips(df, "saturday") == ["VJ1"]
    # Oxford Circus is at about 51.515 N, 0.142 W.
    assert weekday["lat"][0] == pytest.approx(51.515, abs=0.002)
    assert weekday["lon"][0] == pytest.approx(-0.142, abs=0.002)


def test_build_applies_dwell_times(tmp_path: Path) -> None:
    """Delay the departure and later stops by the wait at a stop."""
    df = _build(tmp_path, _document(middle_to="<WaitTime>PT2M</WaitTime>"))

    weekday = df.filter(pl.col("service_day") == "weekday")
    assert weekday["arrival_mins"].to_list() == [480, 481, 485]
    assert weekday["departure_mins"].to_list() == [480, 483, 485]


def test_build_skips_stops_passed_without_stopping(tmp_path: Path) -> None:
    """Leave out passed stops but keep their run time."""
    df = _build(tmp_path, _document(middle_to="<Activity>pass</Activity>"))

    weekday = df.filter(pl.col("service_day") == "weekday")
    assert weekday["station_name"].to_list() == ["Oxford Circus", "Victoria"]
    assert weekday["stop_sequence"].to_list() == [0, 1]
    assert weekday["arrival_mins"].to_list() == [480, 483]


def test_build_counts_past_midnight_for_shifted_trips(tmp_path: Path) -> None:
    """Add a day to trips that leave after midnight."""
    shifted = _journey("VJ1", "00:30:00").replace(
        "</VehicleJourney>",
        "<DepartureDayShift>1</DepartureDayShift></VehicleJourney>",
    )
    df = _build(tmp_path, _document(journeys=shifted))

    assert df["departure_mins"].min() == 1470


@pytest.mark.parametrize(
    ("profile", "weekday_runs", "saturday_runs"),
    [
        (_WEEKDAYS_ONLY, True, False),
        (_WEEKDAYS_ONLY.replace("MondayToFriday", "Tuesday"), True, False),
        (_WEEKDAYS_ONLY.replace("MondayToFriday", "Wednesday"), False, False),
        (_WEEKDAYS_ONLY.replace("MondayToFriday", "Weekend"), False, True),
        (
            _ALL_WEEK + "<SpecialDaysOperation><DaysOfNonOperation><DateRange>"
            "<StartDate>2027-01-23</StartDate><EndDate>2027-01-24</EndDate>"
            "</DateRange></DaysOfNonOperation></SpecialDaysOperation>",
            True,
            False,
        ),
        (
            _WEEKDAYS_ONLY + "<SpecialDaysOperation><DaysOfOperation><DateRange>"
            "<StartDate>2027-01-22</StartDate><EndDate>2027-01-23</EndDate>"
            "</DateRange></DaysOfOperation></SpecialDaysOperation>",
            True,
            True,
        ),
    ],
)
def test_build_applies_vehicle_journey_calendars(
    tmp_path: Path, profile: str, weekday_runs: bool, saturday_runs: bool
) -> None:
    """Prefer a trip's own calendar over the one on its service."""
    journeys = _journey("ALWAYS", "08:00:00") + _journey(
        "VJ1", "09:00:00", f"<OperatingProfile>{profile}</OperatingProfile>"
    )
    df = _build(tmp_path, _document(journeys=journeys))

    assert ("VJ1" in _trips(df, "weekday")) is weekday_runs
    assert ("VJ1" in _trips(df, "saturday")) is saturday_runs


@pytest.mark.parametrize(
    ("start", "end"), [("2027-01-01", "2027-01-18"), ("2027-01-24", "2027-12-31")]
)
def test_build_ignores_expired_and_future_timetables(
    tmp_path: Path, start: str, end: str
) -> None:
    """Skip a timetable whose operating period misses both dates."""
    other = _document(
        code="1-VIC-OTHER", journeys=_journey("OTHER", "08:00:00"), start=start, end=end
    )

    assert _trips(_build(tmp_path, _document(), other), "weekday") == ["VJ1"]


@pytest.mark.parametrize(
    ("old", "new", "message"),
    [
        ("<MondayToSunday/>", "<Holiday/>", "Unsupported TransXChange day type"),
        ("<ServiceCode>1-VIC</ServiceCode>", "", "is missing t:ServiceCode"),
        ("Service>", "Other>", "has no Service"),
        ("OperatingProfile>", "Other>", "1-VIC has no profile"),
    ],
)
def test_build_rejects_unsupported_documents(
    tmp_path: Path, old: str, new: str, message: str
) -> None:
    """Raise instead of silently dropping trips."""
    document = _document()
    assert old in document

    with pytest.raises(ValueError, match=message):
        _build(tmp_path, document.replace(old, new))


def test_build_rejects_two_timetables_for_a_line(tmp_path: Path) -> None:
    """Raise rather than count trips from a temporary timetable twice."""
    with pytest.raises(ValueError, match="Victoria has two timetables on 2027-01-19"):
        _build(tmp_path, _document(), _document(code="1-VIC-TEMP"))


def test_build_separates_dlr_stations_sharing_a_tube_name(tmp_path: Path) -> None:
    """Keep station names unique and average platform positions."""
    tube = _document(
        stops=(
            ("9400ZZLUBNK1", "Bank Underground Station", 532600, 181100),
            ("9400ZZLUBNK2", "Bank", 532800, 181100),
            ("9400ZZLUVIC4", "Victoria", 528900, 179100),
        )
    )
    dlr = _document(
        code="25-DLR",
        line="DLR",
        journeys=_journey("VJ2", "08:00:00"),
        stops=(
            ("9400ZZDLBNK1", "Bank DLR Station", 532700, 181000),
            ("9400ZZDLSHA1", "Shadwell Station DLR", 535000, 180900),
            ("9400ZZDLKGV1", "King George V.", 536000, 181000),
        ),
    )
    df = _build(tmp_path, tube, dlr)

    names = dict(df.select("station_id", "station_name").unique().rows())
    assert names == {
        "940GZZLUBNK": "Bank",
        "940GZZLUVIC": "Victoria",
        "940GZZDLBNK": "Bank DLR",
        "940GZZDLSHA": "Shadwell",
        "940GZZDLKGV": "King George V",
    }
    assert df.filter(pl.col("line") == "DLR")["mode"].unique().to_list() == ["dlr"]
    assert df.filter(pl.col("station_id") == "940GZZLUBNK")["lon"].n_unique() == 1


@pytest.mark.parametrize(
    ("weekday", "saturday", "message"),
    [
        (SATURDAY, SATURDAY, "is not a Monday to Friday"),
        (WEEKDAY, WEEKDAY, "is not a Saturday"),
        (date(2028, 1, 18), SATURDAY, "No Tube or DLR services run on 2028-01-18"),
    ],
)
def test_build_rejects_unusable_dates(
    tmp_path: Path, weekday: date, saturday: date, message: str
) -> None:
    """Raise when a date is the wrong day or outside every timetable."""
    archive = _archive(tmp_path, _document())

    with pytest.raises(ValueError, match=message):
        build_tfl_stop_times(archive, weekday=weekday, saturday=saturday)


def test_build_rejects_archive_without_rail_timetables(tmp_path: Path) -> None:
    """Raise when the archive holds no Tube or DLR files."""
    with pytest.raises(ValueError, match="No Tube or DLR timetables"):
        _build(tmp_path)


@pytest.mark.parametrize(
    ("platform", "station"),
    [
        ("9400ZZLUBNK3", "940GZZLUBNK"),
        ("9400ZZLUHR41", "940GZZLUHR4"),
        ("9400ZZBPSUST2", "940GZZBPSUST"),
    ],
)
def test_station_id_strips_only_the_platform(platform: str, station: str) -> None:
    """Keep digits that belong to the station code."""
    assert _station_id(platform) == station


def test_station_id_rejects_other_codes() -> None:
    """Raise on codes that are not Tube or DLR platforms."""
    with pytest.raises(ValueError, match="Unsupported TfL platform code"):
        _station_id("490000001A")


def test_parse_duration() -> None:
    """Parse the supported parts of an ISO 8601 duration."""
    assert _parse_duration_s("PT1H2M3S") == 3723
    with pytest.raises(ValueError, match="Unsupported TransXChange duration"):
        _parse_duration_s("P1D")


def test_main_tfl_timetable_writes_parquet(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Write the stop times and report trips per line."""
    monkeypatch.setattr(cli, "load_dotenv", lambda: None)
    out = tmp_path / "out" / "stop_times.parquet"
    argv = ["tfl", "timetable", "--archive", str(_archive(tmp_path, _document()))]
    argv += ["--saturday", "2027-01-23", "--out", str(out), "--weekday"]

    assert cli.main([*argv, "2027-01-19"]) == 0
    assert pl.read_parquet(out).height == 6
    assert "TfL weekday trips: Victoria 1" in capsys.readouterr().out

    assert cli.main([*argv, "2027-01-23"]) == 2
    assert "is not a Monday to Friday" in capsys.readouterr().err
