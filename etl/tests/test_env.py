"""Unit tests for commute_etl.env."""

import os
from pathlib import Path

import pytest

from commute_etl.env import load_dotenv


def test_load_dotenv_parses_formats_and_preserves_existing(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Parse supported .env syntax without overriding existing env vars."""
    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join(
            [
                "# Top comment",
                "   # Indented comment",
                "",
                "PLAIN_KEY=plain_value",
                "SPACED_KEY = spaced_value ",
                'DOUBLE_QUOTED="  hello world  "',
                "SINGLE_QUOTED='value=with=equals#and#hash'",
                "UNMATCHED_QUOTE=\"keep_me'",
                "export EXPORTED_KEY=exported_value",
                "export\tTAB_EXPORTED='tab_value'",
                "exported_prefix=not_stripped",
                "MALFORMED_LINE_WITHOUT_EQUALS",
                "=missing_key",
                "EXISTING_KEY=from_file",
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(os, "environ", os.environ.copy())
    keys = [
        "PLAIN_KEY",
        "SPACED_KEY",
        "DOUBLE_QUOTED",
        "SINGLE_QUOTED",
        "UNMATCHED_QUOTE",
        "EXPORTED_KEY",
        "TAB_EXPORTED",
        "exported_prefix",
    ]
    for key in keys:
        os.environ.pop(key, None)
    os.environ["EXISTING_KEY"] = "from_shell"

    load_dotenv(env_file)

    assert os.environ["PLAIN_KEY"] == "plain_value"
    assert os.environ["SPACED_KEY"] == "spaced_value"
    assert os.environ["DOUBLE_QUOTED"] == "  hello world  "
    assert os.environ["SINGLE_QUOTED"] == "value=with=equals#and#hash"
    assert os.environ["UNMATCHED_QUOTE"] == "\"keep_me'"
    assert os.environ["EXPORTED_KEY"] == "exported_value"
    assert os.environ["TAB_EXPORTED"] == "tab_value"
    assert os.environ["exported_prefix"] == "not_stripped"  # noqa: SIM112
    assert os.environ["EXISTING_KEY"] == "from_shell"


def test_load_dotenv_finds_file_in_cwd(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Discover .env directly in the current working directory."""
    (tmp_path / ".env").write_text("CWD_TEST_KEY=from_cwd\n", encoding="utf-8")
    monkeypatch.setattr(os, "environ", os.environ.copy())
    os.environ.pop("CWD_TEST_KEY", None)
    monkeypatch.chdir(tmp_path)

    load_dotenv()

    assert os.environ["CWD_TEST_KEY"] == "from_cwd"


def test_load_dotenv_walks_up_to_repo_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Walk parent directories up to the .git root to find .env."""
    repo_root = tmp_path / "repo"
    nested = repo_root / "etl" / "src"
    nested.mkdir(parents=True)
    (repo_root / ".git").mkdir()
    (repo_root / ".env").write_text("ROOT_TEST_KEY=from_root\n", encoding="utf-8")

    monkeypatch.setattr(os, "environ", os.environ.copy())
    os.environ.pop("ROOT_TEST_KEY", None)
    monkeypatch.chdir(nested)

    load_dotenv()

    assert os.environ["ROOT_TEST_KEY"] == "from_root"


def test_load_dotenv_stops_at_git_root_marker(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Do not traverse past a .git file or directory when searching upward."""
    (tmp_path / ".env").write_text("OUTSIDE_REPO_KEY=leaked\n", encoding="utf-8")
    repo_root = tmp_path / "worktree"
    nested = repo_root / "etl"
    nested.mkdir(parents=True)
    # Worktrees use a .git file rather than a directory.
    (repo_root / ".git").write_text("gitdir: /tmp/fake\n", encoding="utf-8")

    monkeypatch.setattr(os, "environ", os.environ.copy())
    os.environ.pop("OUTSIDE_REPO_KEY", None)
    monkeypatch.chdir(nested)

    load_dotenv()

    assert "OUTSIDE_REPO_KEY" not in os.environ


def test_load_dotenv_missing_explicit_path_is_noop(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Ignore an explicit path that does not exist."""
    monkeypatch.setattr(os, "environ", os.environ.copy())
    os.environ.pop("MISSING_FILE_KEY", None)

    load_dotenv(tmp_path / "nonexistent.env")

    assert "MISSING_FILE_KEY" not in os.environ
