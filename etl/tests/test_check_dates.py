"""Tests for the weekly check on figures typed into the code."""

import importlib.util
import zipfile
from datetime import date
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location(
    "check_dates", _ROOT / "scripts" / "check_dates.py"
)
assert _spec is not None and _spec.loader is not None
check_dates = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(check_dates)


def _write(root: Path, name: str, comment: str) -> None:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"\n{comment}\n", encoding="utf-8")


def test_lists_a_group_once_its_date_has_passed(tmp_path: Path) -> None:
    """Allow the date itself, then point at the line."""
    _write(tmp_path, "web/src/ui/a.ts", " * Check again by 2027-02-20: TfL fares")
    _write(tmp_path, "etl/src/b/c.py", "# Check again by 2027-04-10: council tax")

    assert check_dates.find_overdue(tmp_path, date(2027, 2, 20)) == ([], 2)
    assert check_dates.find_overdue(tmp_path, date(2027, 2, 21)) == (
        ["::error file=web/src/ui/a.ts,line=2::Due a check by 2027-02-20: TfL fares"],
        2,
    )


def test_fails_on_a_date_it_cannot_read(tmp_path: Path) -> None:
    """Never skip a group because its date is mistyped."""
    _write(tmp_path, "web/src/a.ts", "// Check again by March 2027: TfL fares")
    with pytest.raises(ValueError, match="March 2027"):
        check_dates.find_overdue(tmp_path, date(2027, 1, 1))


def test_exit_code_fails_the_job(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fail when something is due, or when there was nothing to read."""
    monkeypatch.setattr(check_dates, "ROOT", tmp_path)
    assert check_dates.main(["2027-02-20"]) == 1
    _write(tmp_path, "web/src/a.ts", "// Check again by 2027-02-20: TfL fares")
    assert check_dates.main(["2027-02-20"]) == 0
    assert check_dates.main(["2027-02-21"]) == 1


def test_reports_timetables_over_four_weeks_old(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Use the newest date TfL gave a file, from only the end of the zip."""
    monkeypatch.setattr(check_dates, "ROOT", tmp_path)
    _write(tmp_path, "web/src/a.ts", "// Check again by 2028-01-01: TfL fares")
    whole = tmp_path / "whole.zip"
    with zipfile.ZipFile(whole, "w") as archive:
        for day in (24, 29, 27):
            info = zipfile.ZipInfo(f"{day}.zip", (2026, 12, day, 16, 0, 0))
            archive.writestr(info, b"x" * 5000)
    end = tmp_path / "end.zip"
    end.write_bytes(whole.read_bytes()[-1000:])

    assert check_dates.main(["2027-01-26", "--timetables", str(end)]) == 0
    assert check_dates.main(["2027-01-27", "--timetables", str(end)]) == 1
    assert "timetables is from 2026-12-29" in capsys.readouterr().out

    # Accept tomorrow, but report a later date instead of calling it new.
    assert check_dates.main(["2026-12-28", "--timetables", str(end)]) == 0
    assert check_dates.main(["2026-12-27", "--timetables", str(end)]) == 1
    assert "in the future" in capsys.readouterr().out


@pytest.mark.parametrize("content", [None, b"<html>Forbidden</html>", b""])
def test_fails_when_it_cannot_date_the_timetables(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    content: bytes | None,
) -> None:
    """Still list the figures that are due when the download failed."""
    monkeypatch.setattr(check_dates, "ROOT", tmp_path)
    _write(tmp_path, "web/src/a.ts", "// Check again by 2027-02-20: TfL fares")
    end = tmp_path / "end.zip"
    if content is not None:
        end.write_bytes(content)

    assert check_dates.main(["2027-02-21", "--timetables", str(end)]) == 1
    printed = capsys.readouterr().out
    assert "TfL fares" in printed
    assert "Cannot date the stored timetables" in printed


def test_every_file_of_typed_in_prices_has_a_date() -> None:
    """Read the real comments, on a day by which all of them are due."""
    overdue, total = check_dates.find_overdue(_ROOT, date(9999, 1, 1))
    assert len(overdue) == total
    for name in ("monthlyCost", "nationalRailFares", "railcard", "fareZones"):
        assert any(f"file=web/src/ui/{name}.ts," in line for line in overdue)
