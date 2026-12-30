"""Tests for TfL TransXChange timetable conversion."""

import io
import zipfile
from datetime import date
from pathlib import Path
from xml.etree import ElementTree as ET

import polars as pl
import pytest

from commute_etl import cli
from commute_etl.transxchange import (
    STOP_TIMES_SCHEMA,
    _build_stations,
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
    mode: str | None = None,
    journeys: str | None = None,
    stops: tuple[tuple[str, str, int, int], ...] = _VICTORIA_STOPS,
    profile: str = _ALL_WEEK,
    start: str = "2027-01-01",
    end: str = "2027-12-31",
    middle_to: str = "",
    pattern_id: str | None = None,
) -> str:
    """Build a one-pattern document calling at three platforms.

    Both run times are 90 seconds, with middle_to added to the To
    element of the middle stop.
    """
    jp_id = pattern_id or f"JP_{code}"
    if journeys is None:
        journeys = _journey("VJ1", "08:00:00")
    points = "".join(
        f"<StopPoint><AtcoCode>{stop}</AtcoCode>"
        f"<Descriptor><CommonName>{name.replace('&', '&amp;')}</CommonName>"
        f"</Descriptor><Place><Location><Easting>{x}</Easting>"
        f"<Northing>{y}</Northing></Location></Place></StopPoint>"
        for stop, name, x, y in stops
    )
    mode_tag = f"<Mode>{mode}</Mode>" if mode is not None else ""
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
{mode_tag}
<StandardService><JourneyPattern id="{jp_id}">
<JourneyPatternSectionRefs>S1</JourneyPatternSectionRefs></JourneyPattern>
</StandardService></Service></Services>
<VehicleJourneys>{journeys.replace("JP_{code}", jp_id)}</VehicleJourneys>
</TransXChange>"""


def _archive(tmp_path: Path, *documents: str) -> Path:
    """Write documents to a nested archive laid out like TfL's."""
    rail = io.BytesIO()
    with zipfile.ZipFile(rail, "w") as inner:
        for index, document in enumerate(documents):
            inner.writestr(f"tfl_1-DOC-_-y05-{index}.xml", document)
        inner.writestr("tfl_62-CAB-_-y05-1.xml", "<TransXChange/>")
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
        (
            date(2028, 1, 18),
            SATURDAY,
            "No Tube, DLR, tram, or river bus services run on 2028-01-18",
        ),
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
    """Raise when the archive holds no supported TfL timetable files."""
    with pytest.raises(ValueError, match="No Tube, DLR, tram, or river bus timetables"):
        _build(tmp_path)


@pytest.mark.parametrize(
    ("platform", "station"),
    [
        ("9400ZZLUBNK3", "940GZZLUBNK"),
        ("9400ZZLUHR41", "940GZZLUHR4"),
        ("9400ZZBPSUST2", "940GZZBPSUST"),
        ("9400ZZCRWMB1", "940GZZCRWMB"),
        ("9400ZZCRWMB2", "940GZZCRWMB"),
        ("9400ZZCRECR1", "940GZZCRECR"),
        ("9300WMP1", "930GWMP"),
        ("9300WMP2", "930GWMP"),
        ("9300CWY", "930GCWY"),
    ],
)
def test_station_id_strips_only_the_platform(platform: str, station: str) -> None:
    """Keep digits that belong to the station or pier code."""
    assert _station_id(platform) == station


def test_station_id_rejects_other_codes() -> None:
    """Raise on codes that are not Tube, DLR, Tram, or River Bus stops."""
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


def _named_archive(
    tmp_path: Path, files: dict[str, str], *, flat: bool = False
) -> Path:
    """Write named XML entries to a TfL-layout nested zip or a flat zip."""
    path = tmp_path / ("flat.zip" if flat else "timetables.zip")
    if flat:
        with zipfile.ZipFile(path, "w") as zf:
            for name, content in files.items():
                zf.writestr(name, content)
        return path

    inner_buf = io.BytesIO()
    with zipfile.ZipFile(inner_buf, "w") as inner:
        for name, content in files.items():
            inner.writestr(name, content)
    with zipfile.ZipFile(path, "w") as outer:
        outer.writestr("BUS FULL.zip", b"ignored")
        outer.writestr("LULDLRTRAMRIVERCABLE FULL 24122026.zip", inner_buf.getvalue())
    return path


def test_build_parses_trams_and_river_bus_alongside_tube(tmp_path: Path) -> None:
    """Extract Tramlink and River Bus with Tube and skip cable car."""
    tube_xml = _document(
        code="1-DIS",
        line="District",
        mode="underground",
        pattern_id="JP_SHARED",
        stops=(
            ("9400ZZLUWIM1", "Wimbledon Underground Station", 524900, 170700),
            ("9400ZZLUECT1", "Earl's Court Underground Station", 525500, 178400),
            ("9400ZZLUWSM1", "Westminster Underground Station", 530100, 179700),
        ),
    )
    tram_xml = _document(
        code="63-TRM",
        line="Tram",
        mode="tram",
        pattern_id="JP_SHARED",
        journeys=_journey("TRAM1", "08:05:00"),
        stops=(
            ("9400ZZCRWMB1", "Wimbledon Tram Stop Platform 1", 524910, 170690),
            ("9400ZZCRMIT1", "Mitcham Tram Stop", 527900, 168900),
            ("9400ZZCRECR1", "East Croydon Tram Stop", 532600, 165600),
        ),
    )
    river_xml = _document(
        code="21-RB1",
        line="RB1",
        mode="ferry",
        pattern_id="JP_SHARED",
        journeys=_journey("RIV1", "08:10:00"),
        stops=(
            ("9300WMP1", "Westminster Pier Berth 1", 530300, 179750),
            ("9300EMB1", "Embankment Pier", 530500, 180350),
            ("9300CWY1", "Canary Wharf Pier", 537200, 180300),
        ),
    )
    cable_car_xml = _document(
        code="62-EAL",
        line="IFS Cloud Cable Car",
        mode="cableCar",
        journeys=_journey("CAB1", "08:00:00"),
    )

    archive = _named_archive(
        tmp_path,
        {
            "tfl_1-DIS-_-y05-1.xml": tube_xml,
            "tfl_63-TRM-_-y05-1.xml": tram_xml,
            "tfl_21-RB1-_-y05-1.xml": river_xml,
            "tfl_62-EAL-_-y05-1.xml": cable_car_xml,
            "tfl_99-PLACEHOLDER.xml": "<ignored/>",
        },
    )

    df = build_tfl_stop_times(
        archive,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        include_trams=True,
        include_river_bus=True,
    )
    assert df.schema == pl.Schema(STOP_TIMES_SCHEMA)
    assert set(df["mode"].unique().to_list()) == {"tube", "tram", "river_bus"}

    weekday = df.filter(pl.col("service_day") == "weekday")
    tram_rows = weekday.filter(pl.col("mode") == "tram")
    assert tram_rows.select(
        "trip_id", "line", "stop_sequence", "station_id", "station_name"
    ).rows() == [
        ("TRAM1", "Tram", 0, "940GZZCRWMB", "Wimbledon Tram"),
        ("TRAM1", "Tram", 1, "940GZZCRMIT", "Mitcham"),
        ("TRAM1", "Tram", 2, "940GZZCRECR", "East Croydon"),
    ]
    # East Croydon sits around 51.375 N, 0.092 W.
    assert tram_rows["lat"][2] == pytest.approx(51.375, abs=0.005)
    assert tram_rows["lon"][2] == pytest.approx(-0.092, abs=0.005)

    river_rows = weekday.filter(pl.col("mode") == "river_bus")
    assert river_rows.select(
        "trip_id", "line", "stop_sequence", "station_id", "station_name"
    ).rows() == [
        ("RIV1", "RB1", 0, "930GWMP", "Westminster Pier"),
        ("RIV1", "RB1", 1, "930GEMB", "Embankment Pier"),
        ("RIV1", "RB1", 2, "930GCWY", "Canary Wharf Pier"),
    ]
    # Westminster Pier sits around 51.501 N, 0.124 W.
    assert river_rows["lat"][0] == pytest.approx(51.501, abs=0.005)
    assert river_rows["lon"][0] == pytest.approx(-0.124, abs=0.005)

    # Toggling include_trams / include_river_bus filters cleanly.
    rail_only = build_tfl_stop_times(
        archive,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        include_trams=False,
        include_river_bus=False,
    )
    assert rail_only["mode"].unique().to_list() == ["tube"]

    trams_only_opt = build_tfl_stop_times(
        archive,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        include_trams=True,
        include_river_bus=False,
    )
    assert set(trams_only_opt["mode"].unique().to_list()) == {"tube", "tram"}

    river_only_opt = build_tfl_stop_times(
        archive,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        include_trams=False,
        include_river_bus=True,
    )
    assert set(river_only_opt["mode"].unique().to_list()) == {"tube", "river_bus"}


def test_build_supports_water_mode_and_weekday_rb6(
    tmp_path: Path,
) -> None:
    """Match <Mode>water</Mode>, MondayToSaturday, and weekday-only RB6."""
    water_river_xml = """<?xml version="1.0" encoding="utf-8"?>
<TransXChange xmlns="http://www.transxchange.org.uk/">
<StopPoints>
  <StopPoint><AtcoCode>9300PUT1</AtcoCode>
    <Descriptor><CommonName>Putney Pier</CommonName></Descriptor>
    <Place><Location>
      <Easting>524140</Easting><Northing>175730</Northing>
    </Location></Place>
  </StopPoint>
  <StopPoint><AtcoCode>9300BFR1</AtcoCode>
    <Descriptor><CommonName>Blackfriars Pier</CommonName></Descriptor>
    <Place><Location>
      <Easting>531700</Easting><Northing>180780</Northing>
    </Location></Place>
  </StopPoint>
</StopPoints>
<JourneyPatternSections><JourneyPatternSection id="S1">
  <JourneyPatternTimingLink>
    <From><StopPointRef>9300PUT1</StopPointRef></From>
    <To><StopPointRef>9300BFR1</StopPointRef></To>
    <RunTime>PT35M</RunTime>
  </JourneyPatternTimingLink>
</JourneyPatternSection></JourneyPatternSections>
<Services><Service><ServiceCode>21-RB6</ServiceCode>
  <Lines><Line><LineName>RB6</LineName></Line></Lines>
  <OperatingPeriod>
    <StartDate>2027-01-01</StartDate><EndDate>2027-12-31</EndDate>
  </OperatingPeriod>
  <OperatingProfile>
    <RegularDayType><DaysOfWeek><MondayToFriday/></DaysOfWeek></RegularDayType>
  </OperatingProfile>
  <Mode>water</Mode>
  <StandardService><JourneyPattern id="JP_RB6">
    <JourneyPatternSectionRefs>S1</JourneyPatternSectionRefs>
  </JourneyPattern></StandardService>
</Service></Services>
<VehicleJourneys>
  <VehicleJourney><VehicleJourneyCode>RB6_1</VehicleJourneyCode>
    <JourneyPatternRef>JP_RB6</JourneyPatternRef>
    <DepartureTime>07:45:00</DepartureTime>
  </VehicleJourney>
</VehicleJourneys>
</TransXChange>"""

    mon_to_sat = (
        "<RegularDayType><DaysOfWeek><MondayToSaturday/></DaysOfWeek></RegularDayType>"
    )
    tram_sat = _document(
        code="63-CR1",
        line="Tram",
        mode="tram",
        profile=mon_to_sat,
        journeys=_journey("TRAM_SAT", "08:00:00"),
        stops=(
            ("9400ZZCRWMB1", "Wimbledon Tram Stop", 524910, 170690),
            ("9400ZZCRMIT1", "Mitcham Tram Stop", 527900, 168900),
            ("9400ZZCRECR1", "East Croydon Tram Stop", 532600, 165600),
        ),
    )

    archive = _named_archive(
        tmp_path,
        {
            "tfl_63-CR1-_-y05-1.xml": tram_sat,
            "river_rb6.xml": water_river_xml,
        },
        flat=True,
    )
    df = build_tfl_stop_times(
        archive,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        include_trams=True,
        include_river_bus=True,
    )

    assert set(df["mode"].unique().to_list()) == {"tram", "river_bus"}
    rb6 = df.filter(pl.col("line") == "RB6")
    assert rb6["service_day"].unique().to_list() == ["weekday"]
    assert rb6["station_id"].to_list() == ["930GPUT", "930GBFR"]
    # Putney Pier sits around 51.467 N, 0.214 W.
    assert rb6["lat"][0] == pytest.approx(51.467, abs=0.005)
    assert rb6["lon"][0] == pytest.approx(-0.214, abs=0.005)
    assert rb6["arrival_mins"].to_list() == [465, 500]
    assert (
        df.filter(
            (pl.col("mode") == "tram") & (pl.col("service_day") == "saturday")
        ).height
        == 3
    )


def test_build_handles_luld_only_archive_with_trams_and_river_enabled(
    tmp_path: Path,
) -> None:
    """Return Tube/DLR cleanly when no tram or river bus files are present."""
    archive = _named_archive(
        tmp_path,
        {
            "tfl_1-VIC-_-y05-1.xml": _document(),
        },
    )
    df = build_tfl_stop_times(
        archive,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        include_trams=True,
        include_river_bus=True,
    )
    assert df["mode"].unique().to_list() == ["tube"]
    assert df.height == 6


def test_build_defaults_to_tube_and_dlr_only(tmp_path: Path) -> None:
    """Keep default build_tfl_stop_times restricted to Tube and DLR modes."""
    dlr_xml = _document(
        code="25-DLR",
        line="DLR",
        journeys=_journey("DLR1", "08:00:00"),
        stops=(
            ("9400ZZDLBNK1", "Bank DLR Station", 532700, 181000),
            ("9400ZZDLSHA1", "Shadwell Station DLR", 535000, 180900),
            ("9400ZZDLKGV1", "King George V.", 536000, 181000),
        ),
    )
    tram_xml = _document(
        code="63-TRM",
        line="Tram",
        mode="tram",
        journeys=_journey("TRAM1", "08:05:00"),
        stops=(
            ("9400ZZCRWMB1", "Wimbledon Tram Stop", 524910, 170690),
            ("9400ZZCRMIT1", "Mitcham Tram Stop", 527900, 168900),
            ("9400ZZCRECR1", "East Croydon Tram Stop", 532600, 165600),
        ),
    )
    river_xml = _document(
        code="21-RB1",
        line="RB1",
        mode="ferry",
        journeys=_journey("RIV1", "08:10:00"),
        stops=(
            ("9300WMP1", "Westminster Pier", 530300, 179750),
            ("9300EMB1", "Embankment Pier", 530500, 180350),
            ("9300CWY1", "Canary Wharf Pier", 537200, 180300),
        ),
    )
    archive = _named_archive(
        tmp_path,
        {
            "tfl_1-VIC-_-y05-1.xml": _document(),
            "tfl_25-DLR-_-y05-1.xml": dlr_xml,
            "tfl_63-TRM-_-y05-1.xml": tram_xml,
            "tfl_21-RB1-_-y05-1.xml": river_xml,
        },
    )

    df = build_tfl_stop_times(archive, weekday=WEEKDAY, saturday=SATURDAY)
    assert set(df["mode"].unique().to_list()) == {"tube", "dlr"}
    assert set(df["line"].unique().to_list()) == {"Victoria", "DLR"}


def test_build_raises_parse_error_on_truncated_tram_xml(tmp_path: Path) -> None:
    """Propagate ET.ParseError when a tram XML entry is truncated."""
    archive = _named_archive(
        tmp_path,
        {
            "tfl_1-VIC-_-y05-1.xml": _document(),
            "tfl_63-TRM-_-y05-1.xml": "<TransXChange><Services>",
        },
    )
    with pytest.raises(ET.ParseError):
        build_tfl_stop_times(
            archive,
            weekday=WEEKDAY,
            saturday=SATURDAY,
            include_trams=True,
        )


def test_build_excludes_woolwich_ferry_from_river_bus(tmp_path: Path) -> None:
    """Skip non-RB ferry services such as Woolwich Ferry."""
    woolwich_ferry_xml = _document(
        code="35-WFF",
        line="Woolwich Ferry",
        mode="ferry",
        journeys=_journey("WFF1", "08:00:00"),
        stops=(
            ("9300WFS1", "Woolwich Ferry South Pier", 543200, 179300),
            ("9300WFN1", "Woolwich Ferry North Pier", 543250, 179800),
            ("9300WFS2", "Woolwich Ferry South Pier", 543200, 179300),
        ),
    )
    river_bus_xml = _document(
        code="21-RB1",
        line="RB1",
        mode="ferry",
        journeys=_journey("RB1_1", "08:10:00"),
        stops=(
            ("9300WMP1", "Westminster Pier", 530300, 179750),
            ("9300EMB1", "Embankment Pier", 530500, 180350),
            ("9300CWY1", "Canary Wharf Pier", 537200, 180300),
        ),
    )
    archive = _named_archive(
        tmp_path,
        {
            "tfl_1-VIC-_-y05-1.xml": _document(),
            "tfl_35-WFF-_-y05-1.xml": woolwich_ferry_xml,
            "tfl_21-RB1-_-y05-1.xml": river_bus_xml,
        },
    )

    df = build_tfl_stop_times(
        archive,
        weekday=WEEKDAY,
        saturday=SATURDAY,
        include_river_bus=True,
    )
    assert set(df["line"].unique().to_list()) == {"Victoria", "RB1"}
    assert "Woolwich Ferry" not in df["line"].to_list()


def test_build_raises_value_error_on_missing_northing(tmp_path: Path) -> None:
    """Raise ValueError rather than AssertionError when Northing is missing."""
    missing_northing = _document().replace("<Northing>181200</Northing>", "")
    with pytest.raises(ValueError, match="is missing t:Place/t:Location/t:Northing"):
        _build(tmp_path, missing_northing)


def test_build_raises_key_error_on_broken_journey_pattern_ref(
    tmp_path: Path,
) -> None:
    """Fail loudly with KeyError on broken section or pattern references."""
    bad_section = _document().replace(
        "<JourneyPatternSectionRefs>S1</JourneyPatternSectionRefs>",
        "<JourneyPatternSectionRefs>MISSING</JourneyPatternSectionRefs>",
    )
    with pytest.raises(KeyError, match="MISSING"):
        _build(tmp_path, bad_section)

    bad_pattern = _document().replace(
        "<JourneyPatternRef>JP_1-VIC</JourneyPatternRef>",
        "<JourneyPatternRef>JP_MISSING</JourneyPatternRef>",
    )
    with pytest.raises(KeyError, match="JP_MISSING"):
        _build(tmp_path, bad_pattern)


def test_build_stations_appends_pier_on_tube_name_collision() -> None:
    """Append Pier when a 9300 pier name matches a Tube station without it."""
    df = _build_stations(
        {
            "9400ZZLUWSM1": ("Westminster Underground Station", 530100, 179700),
            "9400ZZLUCYF1": ("Canary Wharf Underground Station", 537500, 180200),
            "9300WMP1": ("Westminster", 530300, 179750),
            "9300CWY1": ("Canary Wharf Pier", 537200, 180300),
        }
    )
    names = dict(df.select("station_id", "station_name").unique().rows())
    assert names == {
        "940GZZLUWSM": "Westminster",
        "940GZZLUCYF": "Canary Wharf",
        "930GWMP": "Westminster Pier",
        "930GCWY": "Canary Wharf Pier",
    }
