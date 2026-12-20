"""CLI-Anything bridge: drive locally installed `cli-anything-<app>` CLIs.

CLI-Anything (https://github.com/HKUDS/CLI-Anything) generates agent-friendly CLIs for
desktop apps (`cli-anything-obsidian`, `cli-anything-joplin`, ...) that accept a global
`--json` flag. This module lets SecondBrain call the ones YOU chose, safely:

- Opt-in: nothing runs unless the app is listed in APP_CLI_ALLOWED.
- argv only, never a shell; the binary is `cli-anything-<name>` found on PATH.
- Third-party code gets a minimal environment (no DB URL, no OAuth secrets).
- Bounded: 60s timeout, capped output.
- It is only reachable through a `run_app_cli` proposal, which is high-risk,
  individual-only, needs autonomy level 3 and the instance owner's explicit approval.
- Installing CLIs stays a manual step (`pip install cli-anything-hub`, `cli-hub install <app>`).
"""

import json
import os
import re
import shutil
import subprocess

from app.core.config import get_settings

PREFIX = "cli-anything-"
TIMEOUT_S = 60
MAX_OUTPUT = 20_000
MAX_ARGS = 30
MAX_ARG_LEN = 2000
_NAME = re.compile(r"^[a-z0-9][a-z0-9-]{0,40}$")
_ENV_KEEP = ("PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "SHELL")


class AppCliError(Exception):
    pass


def allowed_apps() -> list[str]:
    raw = get_settings().app_cli_allowed or ""
    return [n for n in (x.strip() for x in raw.split(",")) if n]


def validate_name(name: str) -> str:
    if not isinstance(name, str) or not _NAME.match(name):
        raise AppCliError("invalid app name")
    if name not in allowed_apps():
        raise AppCliError(f"{name!r} is not in APP_CLI_ALLOWED")
    return name


def validate_args(args: list[str]) -> list[str]:
    if len(args) > MAX_ARGS:
        raise ValueError(f"at most {MAX_ARGS} arguments")
    for a in args:
        if not isinstance(a, str) or "\x00" in a or len(a) > MAX_ARG_LEN:
            raise ValueError("arguments must be strings under 2000 chars with no NUL")
    return args


def status() -> dict:
    """What the hub shows: enabled?, and which allowed CLIs are actually installed."""
    names = [n for n in allowed_apps() if _NAME.match(n)]
    return {
        "enabled": bool(names),
        "apps": [
            {"name": n, "installed": shutil.which(PREFIX + n) is not None} for n in names
        ],
    }


def _env() -> dict[str, str]:
    return {k: os.environ[k] for k in _ENV_KEEP if k in os.environ}


def run(name: str, args: list[str]) -> dict:
    validate_name(name)
    try:
        validate_args(args)
    except ValueError as exc:
        raise AppCliError(str(exc)) from exc
    binary = shutil.which(PREFIX + name)
    if binary is None:
        raise AppCliError(
            f"{PREFIX}{name} is not installed (pip install cli-anything-hub; cli-hub install {name})"
        )
    try:
        proc = subprocess.run(  # noqa: S603 — argv list, no shell
            [binary, "--json", *args],
            capture_output=True,
            text=True,
            timeout=TIMEOUT_S,
            check=False,
            env=_env(),
        )
    except subprocess.TimeoutExpired as exc:
        raise AppCliError(f"{PREFIX}{name} timed out after {TIMEOUT_S}s") from exc
    except OSError as exc:
        raise AppCliError(f"{PREFIX}{name} failed to start: {exc}") from exc
    if proc.returncode != 0:
        raise AppCliError((proc.stderr.strip() or f"exit {proc.returncode}")[:300])
    out = proc.stdout.strip()
    result: dict = {"app": name, "exit_code": proc.returncode}
    if len(out) <= MAX_OUTPUT:
        try:
            result["data"] = json.loads(out)
            return result
        except ValueError:
            pass
    result["text"] = out[:MAX_OUTPUT] + ("\n…[truncated]" if len(out) > MAX_OUTPUT else "")
    return result
