"""Unit tests for the train crowding summary."""

import json
from collections.abc import Mapping
from pathlib import Path

import httpx
import pytest
from test_housing_prep import (  # pyrefly: ignore[missing-import]
    _write_minimal_xlsx,
)

from commute_etl import crowding
from commute_etl.crowding import (
    CROWDING_PATH,
    Link,
    main,
    read_links,
    read_patterns,
    summarise,
    timetable_name,
)

_GOLDEN = Path(__file__).parents[2] / "engine/router-core/tests/golden/timetable.bin"
_QUARTERS = 96

# Station names in the live timetable of 30 December 2026.
_TIMETABLE_STATIONS = {
    "Bakerloo line": """
        Baker Street; Charing Cross; Edgware Road (Bakerloo line); Elephant &
        Castle; Embankment; Harlesden; Harrow & Wealdstone; Kensal Green; Kenton;
        Kilburn Park; Lambeth North; Maida Vale; Marylebone; North Wembley; Oxford
        Circus; Paddington; Piccadilly Circus; Queen's Park; Regent's Park; South
        Kenton; Stonebridge Park; Warwick Avenue; Waterloo; Wembley Central;
        Willesden Junction
    """,
    "Central line": """
        Bank; Barkingside; Bethnal Green; Bond Street; Buckhurst Hill; Chancery
        Lane; Chigwell; Debden; Ealing Broadway; East Acton; Epping; Fairlop; Gants
        Hill; Grange Hill; Greenford; Hainault; Hanger Lane; Holborn; Holland Park;
        Lancaster Gate; Leyton; Leytonstone; Liverpool Street; Loughton; Marble
        Arch; Mile End; Newbury Park; North Acton; Northolt; Notting Hill Gate;
        Oxford Circus; Perivale; Queensway; Redbridge; Roding Valley; Ruislip
        Gardens; Shepherd's Bush (Central Line); Snaresbrook; South Ruislip; South
        Woodford; St. Paul's; Stratford; Theydon Bois; Tottenham Court Road;
        Wanstead; West Acton; West Ruislip; White City; Woodford
    """,
    "Circle line": """
        Acton Town; Aldgate; Aldgate East; Baker Street; Barbican; Barking; Barons
        Court; Bayswater; Blackfriars; Bow Road; Bromley-By-Bow; Cannon Street;
        Chiswick Park; Ealing Broadway; Ealing Common; Earl's Court; East Ham;
        Edgware Road (Circle line); Embankment; Euston Square; Farringdon;
        Gloucester Road; Goldhawk Road; Great Portland Street; Hammersmith (District
        and Piccadilly); Hammersmith (H&C and Circle Lines); High Street Kensington;
        King's Cross St. Pancras; Ladbroke Grove; Latimer Road; Liverpool Street;
        Mansion House; Mile End; Monument; Moorgate; Notting Hill Gate; Paddington;
        Paddington (H&C Line); Plaistow; Ravenscourt Park; Royal Oak; Shepherd's
        Bush Market; Sloane Square; South Kensington; St James's Park; Stamford
        Brook; Stepney Green; Temple; Tower Hill; Turnham Green; Upton Park;
        Victoria; West Ham; West Kensington; Westbourne Park; Westminster;
        Whitechapel; Wood Lane
    """,
    "District line": """
        Acton Town; Aldgate East; Barking; Barons Court; Bayswater; Becontree;
        Blackfriars; Bow Road; Bromley-By-Bow; Cannon Street; Chiswick Park;
        Dagenham East; Dagenham Heathway; Ealing Broadway; Ealing Common; Earl's
        Court; East Ham; East Putney; Edgware Road (Circle line); Elm Park;
        Embankment; Fulham Broadway; Gloucester Road; Gunnersbury; Hammersmith
        (District and Piccadilly); High Street Kensington; Hornchurch; Kensington
        (Olympia); Kew Gardens; Mansion House; Mile End; Monument; Notting Hill
        Gate; Paddington; Parsons Green; Plaistow; Putney Bridge; Ravenscourt Park;
        Richmond; Sloane Square; South Kensington; Southfields; St James's Park;
        Stamford Brook; Stepney Green; Temple; Tower Hill; Turnham Green; Upminster;
        Upminster Bridge; Upney; Upton Park; Victoria; West Brompton; West Ham; West
        Kensington; Westminster; Whitechapel; Wimbledon; Wimbledon Park
    """,
    "Elizabeth line": """
        Abbey Wood; Acton Main Line; Bond Street; Canary Wharf (Elizabeth line);
        Chadwell Heath; Custom House; Ealing Broadway; Farringdon; Forest Gate;
        Gidea Park; Goodmayes; Hanwell; Harold Wood; Hayes & Harlington; Heathrow
        Terminal 4; Heathrow Terminal 5; Heathrow Terminals 2 & 3; Ilford; Liverpool
        Street; Manor Park; Maryland; Paddington; Romford; Seven Kings; Southall;
        Stratford; Tottenham Court Road; West Drayton; West Ealing; Whitechapel;
        Woolwich (Elizabeth line)
    """,
    "Hammersmith & City line": """
        Aldgate East; Baker Street; Barbican; Barking; Becontree; Bow Road;
        Bromley-By-Bow; Dagenham East; Dagenham Heathway; East Ham; Edgware Road
        (Circle line); Elm Park; Euston Square; Farringdon; Goldhawk Road; Great
        Portland Street; Hammersmith (H&C and Circle Lines); Hornchurch; King's
        Cross St. Pancras; Ladbroke Grove; Latimer Road; Liverpool Street; Mile End;
        Moorgate; Paddington (H&C Line); Plaistow; Royal Oak; Shepherd's Bush
        Market; Stepney Green; Upminster; Upminster Bridge; Upney; Upton Park; West
        Ham; Westbourne Park; Whitechapel; Wood Lane
    """,
    "Jubilee line": """
        Baker Street; Bermondsey; Bond Street; Canada Water; Canary Wharf; Canning
        Town; Canons Park; Dollis Hill; Finchley Road; Green Park; Kilburn;
        Kingsbury; London Bridge; Neasden; North Greenwich; Queensbury; Southwark;
        St John's Wood; Stanmore; Stratford; Swiss Cottage; Waterloo; Wembley Park;
        West Ham; West Hampstead; Westminster; Willesden Green
    """,
    "Metropolitan line": """
        Aldgate; Amersham; Baker Street; Barbican; Chalfont & Latimer; Chesham;
        Chorleywood; Croxley; Eastcote; Euston Square; Farringdon; Finchley Road;
        Great Portland Street; Harrow-on-the-Hill; Hillingdon; Ickenham; King's
        Cross St. Pancras; Liverpool Street; Moor Park; Moorgate; North Harrow;
        Northwick Park; Northwood; Northwood Hills; Pinner; Preston Road; Rayners
        Lane; Rickmansworth; Ruislip; Ruislip Manor; Uxbridge; Watford; Wembley
        Park; West Harrow
    """,
    "Mildmay": """
        Acton Central; Brondesbury; Brondesbury Park; Caledonian Road & Barnsbury;
        Camden Road; Canonbury; Clapham Junction; Dalston Kingsland; Finchley Road &
        Frognal; Gospel Oak; Gunnersbury; Hackney Central; Hackney Wick; Hampstead
        Heath; Highbury & Islington; Homerton; Imperial Wharf; Kensal Rise;
        Kensington (Olympia); Kentish Town West; Kew Gardens; Richmond; Shepherd's
        Bush (Central Line); South Acton; Stratford; West Brompton; West Hampstead;
        Willesden Junction
    """,
    "Northern line": """
        Angel; Archway; Balham; Bank; Battersea Power Station; Belsize Park;
        Borough; Brent Cross; Burnt Oak; Camden Town; Chalk Farm; Charing Cross;
        Clapham Common; Clapham North; Clapham South; Colindale; Colliers Wood; East
        Finchley; Edgware; Elephant & Castle; Embankment; Euston; Finchley Central;
        Golders Green; Goodge Street; Hampstead; Hendon Central; High Barnet;
        Highgate; Kennington; Kentish Town; King's Cross St. Pancras; Leicester
        Square; London Bridge; Mill Hill East; Moorgate; Morden; Mornington
        Crescent; Nine Elms; Old Street; Oval; South Wimbledon; Stockwell; Tooting
        Bec; Tooting Broadway; Tottenham Court Road; Totteridge & Whetstone; Tufnell
        Park; Warren Street; Waterloo; West Finchley; Woodside Park
    """,
    "Piccadilly line": """
        Acton Town; Alperton; Arnos Grove; Arsenal; Barons Court; Boston Manor;
        Bounds Green; Caledonian Road; Cockfosters; Covent Garden; Ealing Common;
        Earl's Court; Eastcote; Finsbury Park; Gloucester Road; Green Park;
        Hammersmith (District and Piccadilly); Hatton Cross; Heathrow Terminal 4;
        Heathrow Terminal 5; Heathrow Terminals 2 & 3; Hillingdon; Holborn; Holloway
        Road; Hounslow Central; Hounslow East; Hounslow West; Hyde Park Corner;
        Ickenham; King's Cross St. Pancras; Knightsbridge; Leicester Square; Manor
        House; North Ealing; Northfields; Oakwood; Osterley; Park Royal; Piccadilly
        Circus; Rayners Lane; Ruislip; Ruislip Manor; Russell Square; South Ealing;
        South Harrow; South Kensington; Southgate; Sudbury Hill; Sudbury Town;
        Turnham Green; Turnpike Lane; Uxbridge; Wood Green
    """,
    "Suffragette": """
        Barking; Barking Riverside; Blackhorse Road; Crouch Hill; Gospel Oak;
        Harringay Green Lanes; Leyton Midland Road; Leytonstone High Road; South
        Tottenham; Upper Holloway; Walthamstow Queens Road; Wanstead Park;
        Woodgrange Park
    """,
    "Victoria line": """
        Blackhorse Road; Brixton; Euston; Finsbury Park; Green Park; Highbury &
        Islington; King's Cross St. Pancras; Oxford Circus; Pimlico; Seven Sisters;
        Stockwell; Tottenham Hale; Vauxhall; Victoria; Walthamstow Central; Warren
        Street
    """,
    "Waterloo & City line": """
        Bank; Waterloo
    """,
    "Windrush": """
        Anerley; Battersea Park; Brockley; Canada Water; Canonbury; Clapham High
        Street; Clapham Junction; Crystal Palace; Dalston Junction; Denmark Hill;
        Forest Hill; Haggerston; Highbury & Islington; Honor Oak Park; Hoxton; New
        Cross; New Cross Gate; Norwood Junction; Peckham Rye; Penge West; Queens
        Road Peckham; Rotherhithe; Shadwell; Shoreditch High Street; Surrey Quays;
        Sydenham; Wandsworth Road; Wapping; West Croydon; Whitechapel
    """,
}


def _link(
    line: str,
    hop: tuple[str, str],
    loads: Mapping[int, float],
    trains: Mapping[int, float],
    node: str = "a>b",
) -> Link:
    """Build a link from the quarter hours that have passengers or trains."""
    return Link(
        line=line,
        node=node,
        hop=hop,
        loads=[loads.get(i, 0) for i in range(_QUARTERS)],
        trains=[trains.get(i, 0) for i in range(_QUARTERS)],
    )


def test_shipped_file_covers_every_station_in_the_timetable() -> None:
    """Match names exactly, because the map looks figures up by name."""
    summary = json.loads(CROWDING_PATH.read_text())
    stations = {
        line: {stop for hop in hops for stop in hop.split(" > ")}
        for line, hops in summary["lines"].items()
    }
    # A few late or early trains run on along the District line.
    for line in ("Circle line", "Hammersmith & City line"):
        stations[line] = stations["Hammersmith & City line"] | stations["District line"]
    for line, names in _TIMETABLE_STATIONS.items():
        timetable = {" ".join(name.split()) for name in names.split(";")}
        assert timetable - stations[line] <= {"Battersea Park"}, line

    times = summary["times"]
    assert times == sorted(times)
    for hops in summary["lines"].values():
        assert all(len(values) == len(times) for values in hops.values())


def test_averages_passengers_over_trains_in_the_hour_around_each_time() -> None:
    """Weigh every train equally, and share an average between platforms."""
    # Quarter hour 12 starts at 08:00, so 08:00 covers quarters 10 to 13.
    trains = {10: 1, 11: 2, 12: 3, 13: 2, 14: 100, 30: 2}
    links = [
        _link(
            "Northern",
            ("Oval", "Kennington (Bank)"),
            {10: 800, 13: 2400, 30: 900},
            trains,
        ),
        _link(
            "Northern",
            ("Oval", "Kennington (Charing Cross)"),
            {12: 800},
            {12: 2, 13: 0},
        ),
    ]
    lines, missing = summarise(
        links, (480, 750), {"Northern line": [("Oval", "Kennington")]}
    )
    # 4,000 passengers on 10 trains, and too few trains to judge by 12:30.
    assert lines["Northern line"] == {"Oval > Kennington": [40, None]}
    assert missing == []


def test_fast_trains_use_the_busiest_part_of_the_stretch_they_skip() -> None:
    """Give a hop that TfL splits in two the fuller half's figure."""
    links = [
        _link("Piccadilly", ("Acton Town", "Turnham Green"), {10: 900}, {10: 3}),
        _link(
            "Piccadilly", ("Turnham Green", "Hammersmith (DIS)"), {10: 1020}, {10: 3}
        ),
    ]
    hammersmith = "Hammersmith (District and Piccadilly)"
    lines, _ = summarise(
        links,
        (480,),
        {
            "Piccadilly line": [
                ("Acton Town", hammersmith),
                ("Acton Town", "Turnham Green", hammersmith),
            ]
        },
    )
    assert lines["Piccadilly line"][f"Acton Town > {hammersmith}"] == [34]


def test_fast_trains_have_no_figure_when_part_of_the_stretch_is_unknown() -> None:
    """Never let the known parts hide one that could be busier."""
    hop = ("Acton Town", "Turnham Green")
    links = [
        _link("Piccadilly", hop, {10: 900, 18: 900}, {10: 3, 18: 3}),
        _link("Piccadilly", ("Turnham Green", "Barons Court"), {10: 990}, {10: 3}),
    ]
    lines, missing = summarise(
        links,
        (480, 600),
        {
            "Piccadilly line": [
                ("Acton Town", "Barons Court"),
                ("Acton Town", "Turnham Green", "Barons Court"),
            ]
        },
    )
    assert lines["Piccadilly line"]["Acton Town > Turnham Green"] == [30, 30]
    assert lines["Piccadilly line"]["Acton Town > Barons Court"] == [33, None]
    assert missing == []


def test_circle_trains_share_figures_with_hammersmith_and_city_ones() -> None:
    """Report hops that TfL has no figures for instead of guessing."""
    links = [_link("H&C and Circle", ("Aldgate", "Tower Hill"), {10: 270}, {10: 3})]
    links.append(_link("District", ("Tower Hill", "Upney"), {10: 270}, {10: 3}))
    lines, missing = summarise(
        links,
        (480,),
        {
            "Circle line": [("Aldgate", "Tower Hill", "Upney")],
            "District line": [("Tower Hill", "Upney")],
        },
    )
    assert lines["Hammersmith & City line"] == {"Aldgate > Tower Hill": [9]}
    assert missing == ["Hammersmith & City line: Tower Hill to Upney"]


@pytest.mark.parametrize(
    ("line", "hop", "message"),
    [
        ("Bakerloo 2", ("Oval", "Stockwell"), "Unknown line: Bakerloo 2"),
        ("Northern", ("Oval", "Atlantis LU"), "Unknown station on the Northern"),
        ("Northern", ("Oval", "Oval"), "No figures for these stations"),
    ],
)
def test_fails_when_a_line_or_station_is_in_one_source_only(
    line: str, hop: tuple[str, str], message: str
) -> None:
    """Stop rather than ship a file with a silent gap."""
    links = [_link(line, hop, {10: 270}, {10: 3})]
    with pytest.raises(ValueError, match=message):
        summarise(links, (480,), {"Northern line": [("Oval", "Stockwell")]})


@pytest.mark.parametrize(
    ("name", "line", "node", "expected"),
    [
        ("Balham LU", "Northern", "BALu_NOR_NB", "Balham"),
        ("St. James's Park", "District", "SJPu_DIS_EB", "St James's Park"),
        ("Bank and Monument", "District", "MONu_DIS_EB", "Monument"),
        ("Bank and Monument", "Central", "BNKu_CEN_EB", "Bank"),
        ("Paddington TfL", "H&C and Circle", "PADu_HAM_WB", "Paddington (H&C Line)"),
        ("Paddington TfL", "H&C and Circle", "PADu_DIS_WB", "Paddington"),
        ("Kensington (Olympia)", "District", "KOLu_DIS_NB", "Kensington (Olympia)"),
    ],
)
def test_station_names_follow_the_timetable(
    name: str, line: str, node: str, expected: str
) -> None:
    """Handle networks, punctuation and stations with several names."""
    known = {
        "balham": "Balham",
        "bank": "Bank",
        "kensingtonolympia": "Kensington (Olympia)",
        "monument": "Monument",
        "paddington": "Paddington",
        "paddingtonhandcline": "Paddington (H&C Line)",
        "stjamesspark": "St James's Park",
    }
    assert timetable_name(name, line, node, known) == expected


def test_reads_the_stations_of_each_line_from_a_timetable() -> None:
    """Read the file that the engine and the map share."""
    assert read_patterns(_GOLDEN.read_bytes()) == {"R": {("A", "B", "C")}}


def _sheet(values: Mapping[str, Mapping[int, float | None]]) -> list[list[object]]:
    """Lay out both ways between Oval and Stockwell as TfL's workbook does."""
    hours = [f"{5 + i // 4:02}{i % 4 * 15:02}" for i in range(_QUARTERS)]
    headings = [f"Column {i}" for i in range(17)]
    rows: list[list[object]] = [["Title"], ["Hours"], [*headings, *hours]]
    for direction, (start, end) in {
        "SB": ("Oval", "Stockwell"),
        "NB": ("Stockwell", "Oval"),
    }.items():
        key = f"{start}_NOR_{direction}>{end}_NOR_{direction}@NOR"
        quarters = [values[direction].get(i, 0) for i in range(_QUARTERS)]
        # The totals before the first quarter hour must never count as one.
        stations = ["1", "a", f"{start} LU", "2", "b", f"{end} LU"]
        rows.append([key, "Northern", direction, 1, *stations, *[9e9] * 7, *quarters])
    return rows


@pytest.fixture
def workbook(tmp_path: Path) -> Path:
    """Write a day with different trains and passengers each way."""
    path = tmp_path / "tfl.xlsx"
    trains = {i: 1 for i in range(_QUARTERS)}
    sheets = [
        # Quarter hour 12 starts at 08:00, and an empty cell means nobody.
        (
            "Link_Loads",
            _sheet({"SB": {10: 400, 11: None, 95: 7}, "NB": {0: 5, 12: 1200}}),
        ),
        ("Link_Frequencies", _sheet({"SB": trains, "NB": {**trains, 45: None}})),
    ]
    _write_minimal_xlsx(path, sheets)
    return path


def test_reads_each_direction_and_quarter_hour_of_a_workbook(workbook: Path) -> None:
    """Start at 05:00, keep the last column, and count empty cells as zero."""
    south, north = read_links(workbook)
    assert (south.line, south.node) == ("Northern", "Oval_NOR_SB>Stockwell_NOR_SB")
    assert south.hop == ("Oval LU", "Stockwell LU")
    assert north.hop == ("Stockwell LU", "Oval LU")
    loads = {10: 400, 95: 7}
    assert south.loads == [loads.get(i, 0) for i in range(_QUARTERS)]
    assert [north.loads[0], north.loads[12]] == [5, 1200]
    assert south.trains == [1] * _QUARTERS
    assert north.trains == [int(i != 45) for i in range(_QUARTERS)]


def test_command_downloads_a_workbook_and_writes_the_file(
    workbook: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Write each direction's figures by time for the map to read."""
    urls: list[str] = []

    def get(url: str, **_: object) -> httpx.Response:
        urls.append(url)
        request = httpx.Request("GET", url)
        return httpx.Response(200, content=workbook.read_bytes(), request=request)

    patterns = {"Northern line": {("Oval", "Stockwell"), ("Stockwell", "Oval")}}
    monkeypatch.setattr(httpx, "get", get)
    monkeypatch.setattr(crowding, "read_patterns", lambda _: patterns)
    out = tmp_path / "crowding.json"
    main([str(_GOLDEN), "--out", str(out)])

    # Tuesday to Thursday is the only day the map needs.
    (url,) = urls
    assert url.endswith(f"/NBT{crowding.YEAR % 100}TWT_Outputs.xlsx")
    summary = json.loads(out.read_text())
    assert summary["year"] == crowding.YEAR
    figures = {
        hop: dict(zip(summary["times"], values, strict=True))
        for hop, values in summary["lines"]["Northern line"].items()
    }
    # Four trains an hour carry 400 people south around 08:00, and 1,200 north.
    south, north = figures["Oval > Stockwell"], figures["Stockwell > Oval"]
    assert (south[450], south[480], south[510]) == (10, 10, 0)
    assert (north[450], north[480], north[510]) == (0, 30, 30)
    # Three trains are still enough at 16:00.
    assert north[960] == 0
    assert "Wrote 2 hops" in capsys.readouterr().out


def test_command_keeps_the_old_file_when_the_download_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fail before writing anything."""
    request = httpx.Request("GET", "https://example.com")
    monkeypatch.setattr(
        httpx, "get", lambda *_, **__: httpx.Response(404, request=request)
    )
    out = tmp_path / "crowding.json"
    out.write_text("old")
    with pytest.raises(httpx.HTTPStatusError):
        main([str(_GOLDEN), "--out", str(out)])
    assert out.read_text() == "old"
