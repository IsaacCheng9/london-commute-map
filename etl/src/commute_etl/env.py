"""Minimal stdlib loader for local .env files."""

import os
from pathlib import Path


def _find_dotenv(start: Path) -> Path | None:
    """Locate a .env file in start or its ancestors up to the repo root.

    Args:
        start: Starting directory for the upward search.

    Returns:
        Path to the first .env file found, or None if none exists before the
        repository root.
    """
    current = start.resolve()
    for directory in (current, *current.parents):
        candidate = directory / ".env"
        if candidate.is_file():
            return candidate
        if (directory / ".git").exists():
            break
    return None


def _parse_line(raw_line: str) -> tuple[str, str] | None:
    """Parse a single KEY=VALUE line from a .env file.

    Args:
        raw_line: Raw line read from the file.

    Returns:
        A (key, value) tuple, or None for blank, comment, or invalid lines.
    """
    line = raw_line.strip()
    if not line or line.startswith("#"):
        return None
    if line.startswith("export") and len(line) > 6 and line[6].isspace():
        line = line[6:].lstrip()
    if "=" not in line:
        return None
    key, value = line.split("=", 1)
    key = key.strip()
    value = value.strip()
    if not key:
        return None
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        value = value[1:-1]
    return key, value


def load_dotenv(path: Path | None = None) -> None:
    """Load environment variables from a .env file into os.environ.

    Existing environment variables are preserved via os.environ.setdefault.
    When path is None, searches the current working directory and parent
    directories up to the repository root. Does nothing if no file is found.

    Args:
        path: Optional explicit path to a .env file.
    """
    target = path if path is not None else _find_dotenv(Path.cwd())
    if target is None or not target.is_file():
        return
    with target.open(encoding="utf-8") as handle:
        for raw_line in handle:
            parsed = _parse_line(raw_line)
            if parsed is not None:
                key, value = parsed
                os.environ.setdefault(key, value)
