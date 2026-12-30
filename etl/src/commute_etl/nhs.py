"""Read which GP surgeries and hospitals the NHS lists as open to the public.

The lists give postcodes, not coordinates. OpenStreetMap cannot decide what
counts, because it tags laboratories, single departments and specialist
clinics like hospitals and GPs.
"""

from __future__ import annotations

import csv
import re
from collections.abc import Iterator
from pathlib import Path
from typing import NamedTuple

from commute_etl.housing_prep import normalize_postcode
from commute_etl.places import clean_name

# https://digital.nhs.uk/services/organisation-data-service/data-search-and-export/csv-downloads/gp-and-gp-practice-related-data
_ODS_REPORT = "https://www.odsdatasearchandexport.nhs.uk/api/getReport?report="
GP_PRACTICES_URL = f"{_ODS_REPORT}epraccur"
GP_BRANCHES_URL = f"{_ODS_REPORT}ebranchs"
# Check again by 2027-11-30: hospital list, which comes out each autumn
# Replace the link with the new Site data file, update `MIN_HOSPITAL_LINES`, and
# check that `_HOSPITAL_NAMES` still suits it.
# https://digital.nhs.uk/data-and-information/publications/statistical/estates-returns-information-collection
HOSPITALS_URL = (
    "https://files.digital.nhs.uk/75/EEA227/"
    "ERIC%20-%202025_26%20-%20Site%20data%20-%20v3.csv"
)
# Reject a list that is shorter than usual, as it would hide real places. Each
# minimum is about 95% of the December 2026 count: 6,514, 2,535 and 587. If real
# closures ever reach one, check the list and lower it.
MIN_GP_PRACTICES = 6_200
MIN_GP_BRANCHES = 2_400
MIN_HOSPITALS = 555
# Count every line of the GP list too, out of 15,927. Its later part is mostly
# closed and other services, so a cut-off list can keep enough practices.
MIN_GP_LINES = 15_100
# The hospital list never changes at one address, so expect every line of it.
MIN_HOSPITAL_LINES = 2_925

# The ODS code list gives RO76 to GP practices. Other codes cover out-of-hours
# services, walk-in centres, prisons and so on.
_GP_PRACTICE_ROLE = "RO76"
# Some RO76 entries are not surgeries that anyone nearby can register with.
# "SAS" is the Special Allocation Scheme, for patients other surgeries removed.
_RESTRICTED_GP_RE = re.compile(
    r"\b(?:SAS|ALLOCATION|SELECT CARE|ONE CARE|CARE HOMES?|BROMLEAG CARE|RHND"
    r"|ROYAL HOSPITAL CHELSEA|HOMELESS|FEDERAT\w+|PCN|COVID|DERMATOLOGY"
    r"|GYNAECOLOGY|BRIDGING)\b"
)
# These take only some patients too, but their names do not say so. Add one only
# when its own, NHS, council, or CQC page says who it is for.
_RESTRICTED_GP_CODES = frozenset(
    {
        "E87768",  # King's College London students and staff.
        "E87772",  # Homeless people, at Great Chapel Street.
        "F84632",  # Homeless people, at the Greenhouse.
        "F84733",  # Homeless people, at Health E1.
        "H85691",  # Residents of the Nightingale House care home.
        "Y00182",  # Homeless people and asylum seekers, at Rainbow.
        "Y01253",  # Slough's drug and alcohol service.
        "Y02674",  # Homeless people, at Camden Health Improvement.
        "Y03434",  # Specialist clinics inside Stratford Village Surgery.
    }
)
# Rank the site types to name a postcode shared by several hospitals.
_ACUTE_TYPES = ("General acute hospital", "Specialist hospital (acute only)")
_COMMUNITY_TYPES = (
    "Mixed service hospital",
    "Community hospital (with inpatient beds)",
    "Community hospital / clinic (no inpatient beds)",
    # Covers some community hospitals, such as Potters Bar, but also hospices
    # and care homes, which the name check leaves out.
    "Other inpatient",
)
# Correct misspelt, outdated or unclear names near London, by site code.
_HOSPITAL_NAMES = {
    "R1H12": "Royal London Hospital",
    "R1HM0": "St Bartholomew's Hospital",
    "R1K01": "Northwick Park and St Mark's Hospitals",
    "RALRA": "Edgware Community Hospital",
    "RJ731": "Queen Mary's Hospital",
    "RJZ01": "King's College Hospital",
    "RN707": "Darent Valley Hospital",
    "RRV03": "University College Hospital",
    "RRV30": "University College Hospital at Westmoreland Street",
    "RRVNQ": "National Hospital for Neurology and Neurosurgery",
    "RVRL4": "Molesey Hospital",
    "P1E8B": "Teddington Memorial Hospital",
    "RDU01": "Frimley Park Hospital",
}
_SMALL_WORDS = frozenset(
    {"and", "at", "by", "for", "in", "near", "of", "on", "the", "to", "with"}
)
_CAPITALS = frozenset({"GP", "II", "III", "NHS", "UCL", "UK", "VII"})
_SHORT_FORMS = {
    "CTR": "Centre",
    "CTRE": "Centre",
    "DR": "Dr",
    "DRS": "Drs",
    "GRP": "Group",
    "HTH": "Health",
    "LTD": "Ltd",
    "MED": "Medical",
    "PRAC": "Practice",
    "PRACT": "Practice",
    "PTNR": "Partner",
    "PTNRS": "Partners",
    "RD": "Road",
    "ST": "St",
    "SURG": "Surgery",
}


class GpBranch(NamedTuple):
    """One open branch surgery, with the code of the practice running it."""

    practice_code: str
    postcode: str
    name: str


class NhsLists(NamedTuple):
    """Open NHS places, each as a normalised postcode and a readable name."""

    practices: dict[str, tuple[str, str]]
    branches: list[GpBranch]
    hospitals: dict[str, str]


def nhs_name(raw: str) -> str:
    """Put an upper-case NHS name in normal capitals, without a leading The.

    Spell out short forms such as `MED.CTR.`, and keep initials such as `JS`,
    `E12` and the `AJ` in `DR AJ SKINNER`.
    """

    def fix(match: re.Match[str]) -> str:
        word = match[1]
        if word in _SHORT_FORMS:
            # Drop the full stop, which may be all that separates two words.
            return _SHORT_FORMS[word] + (" " if match[2] else "")
        is_initials = len(word) <= 3 and not re.search("[AEIOUY]", word)
        after_dr = len(word) == 2 and re.search(r"\bDRS?\W+$", name[: match.start()])
        if (
            word.lower() in _SMALL_WORDS
            and match.start() > 0
            or re.fullmatch(r"\d+(?:ST|ND|RD|TH)", word)
        ):
            fixed = word.lower()
        elif is_initials or after_dr or word in _CAPITALS or re.search(r"\d", word):
            fixed = word
        elif prefix := re.match(r"MC(?=\w{3})|[DO]'", word):
            rest = word[prefix.end() :].capitalize()
            fixed = prefix[0].capitalize() + rest
        else:
            fixed = word.capitalize()
        return fixed + match[2]

    name = clean_name(raw).upper().removeprefix("THE ")
    return clean_name(re.sub(r"([^\W_]+(?:'[^\W_]+)*)(\.?)", fix, name))


def _read_rows(path: Path, encoding: str, width: int) -> Iterator[list[str]]:
    with path.open(encoding=encoding, newline="") as handle:
        yield from (row for row in csv.reader(handle) if len(row) >= width)


def _require(count: int, minimum: int, label: str) -> None:
    if count < minimum:
        raise ValueError(f"{label} has {count} rows, not {minimum} or more")


def parse_gp_practices(path: Path) -> dict[str, tuple[str, str]]:
    """Map each open practice's code to its postcode and name.

    Args:
        path: The ODS `epraccur` report, which has no header.

    Raises:
        ValueError: If the list is shorter than usual.
    """
    rows = list(_read_rows(path, "utf-8-sig", 26))
    _require(len(rows), MIN_GP_LINES, "GP practice list")
    practices = {
        row[0]: (normalize_postcode(row[9]), nhs_name(row[1]))
        for row in rows
        if row[12] == "ACTIVE"
        and _GP_PRACTICE_ROLE in row[25].split("|")
        and row[0] not in _RESTRICTED_GP_CODES
        and not _RESTRICTED_GP_RE.search(row[1])
    }
    _require(len(practices), MIN_GP_PRACTICES, "GP practice list")
    return practices


def parse_gp_branches(path: Path) -> list[GpBranch]:
    """List the branch surgeries with no closing date.

    Args:
        path: The ODS `ebranchs` report, which has no header.

    Raises:
        ValueError: If the list is shorter than usual.
    """
    branches = [
        GpBranch(row[14], normalize_postcode(row[9]), nhs_name(row[1]))
        for row in _read_rows(path, "utf-8-sig", 15)
        if not row[11] and not _RESTRICTED_GP_RE.search(row[1])
    ]
    _require(len(branches), MIN_GP_BRANCHES, "GP branch list")
    return branches


def parse_hospitals(path: Path) -> dict[str, str]:
    """Map the postcode of each NHS hospital to its name.

    Count every acute hospital, and community hospitals that are called a
    hospital. Private hospitals are not in this list. Leave out mental health
    sites, which mix hospitals with offices and rarely take walk-in patients.

    Args:
        path: Site data from the NHS Estates Returns Information Collection.

    Raises:
        ValueError: If columns are missing or the list is shorter than usual.
    """
    lines = list(_read_rows(path, "cp1252", 13))
    _require(len(lines), MIN_HOSPITAL_LINES, "Hospital list")
    rows = iter(lines)
    header = next((row for row in rows if "Site Type" in row), None)
    if header is None:
        raise ValueError("Hospital list has no Site Type column")
    columns = [
        header.index(name)
        for name in (
            "Site Code",
            "Site Name",
            "Post Code",
            "Site Type",
            "Non Inpatient Type",
        )
    ]
    ranked: list[tuple[bool, int, str, str]] = []
    for row in rows:
        code, name, postcode, site_type, clinic_type = (row[i] for i in columns)
        kinds = (*_ACUTE_TYPES, *_COMMUNITY_TYPES)
        kind = clinic_type if site_type == "Non inpatient" else site_type
        unnamed = "HOSPITAL" not in name.upper()
        if kind in kinds and (kind in _ACUTE_TYPES or not unnamed):
            label = _HOSPITAL_NAMES.get(code) or nhs_name(name)
            ranked.append(
                (unnamed, kinds.index(kind), normalize_postcode(postcode), label)
            )
    _require(len(ranked), MIN_HOSPITALS, "Hospital list")
    # Let the best-ranked name for each postcode overwrite the rest.
    return {postcode: name for *_, postcode, name in sorted(ranked, reverse=True)}
