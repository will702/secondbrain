"""CLI-Anything bridge: opt-in, allowlisted, argv-only, always one explicit approval."""

import json
import subprocess

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.main import app
from app.models import User
from app.models.enums import ProposalStatus
from app.services.integrations import appcli
from app.services.proposals.service import INDIVIDUAL_ONLY, decide, propose


@pytest.fixture
def client():
    with TestClient(app) as c:
        r = c.post(
            "/auth/register",
            json={"email": "cli@example.com", "password": "correct-horse-1", "display_name": "C"},
        )
        assert r.status_code in (200, 201), r.text
        yield c


@pytest.fixture
def user(client, db) -> User:
    return db.query(User).filter(User.email == "cli@example.com").one()


@pytest.fixture
def allowed(monkeypatch):
    monkeypatch.setattr(appcli, "allowed_apps", lambda: ["obsidian", "joplin"])


@pytest.fixture
def fake_run(monkeypatch, allowed):
    """Pretend cli-anything-obsidian is installed and record how it was invoked."""
    calls = []
    monkeypatch.setattr(appcli.shutil, "which", lambda n: f"/usr/local/bin/{n}" if n == "cli-anything-obsidian" else None)

    def run(argv, **kw):
        calls.append((argv, kw))
        return subprocess.CompletedProcess(argv, 0, json.dumps({"ok": True, "notes": 3}), "")

    monkeypatch.setattr(appcli.subprocess, "run", run)
    return calls


def test_off_by_default():
    assert appcli.allowed_apps() == []
    assert appcli.status() == {"enabled": False, "apps": []}


def test_status_lists_installed_vs_missing(fake_run):
    st = appcli.status()
    assert st["enabled"] is True
    by = {a["name"]: a for a in st["apps"]}
    assert by["obsidian"]["installed"] is True and by["joplin"]["installed"] is False


def test_run_is_argv_only_with_json_flag_and_timeout(fake_run, monkeypatch):
    monkeypatch.setenv("SESSION_SECRET", "hunter2")
    out = appcli.run("obsidian", ["note", "search", "$(rm -rf ~); `x` \n 'q'"])
    argv, kw = fake_run[0]
    assert argv == ["/usr/local/bin/cli-anything-obsidian", "--json", "note", "search", "$(rm -rf ~); `x` \n 'q'"]
    assert not kw.get("shell") and kw["timeout"] <= 120
    assert "SESSION_SECRET" not in kw["env"] and "DATABASE_URL" not in kw["env"], (
        "third-party CLIs must not inherit SecondBrain's secrets"
    )
    assert out["data"] == {"ok": True, "notes": 3} and out["exit_code"] == 0


def test_non_json_output_is_returned_as_text(monkeypatch, fake_run):
    monkeypatch.setattr(
        appcli.subprocess, "run", lambda argv, **kw: subprocess.CompletedProcess(argv, 0, "plain text", "")
    )
    assert appcli.run("obsidian", ["x"])["text"] == "plain text"


def test_output_is_capped(monkeypatch, fake_run):
    big = "x" * (appcli.MAX_OUTPUT * 3)
    monkeypatch.setattr(
        appcli.subprocess, "run", lambda argv, **kw: subprocess.CompletedProcess(argv, 0, big, "")
    )
    assert len(appcli.run("obsidian", ["x"])["text"]) <= appcli.MAX_OUTPUT + 50


def test_nonzero_exit_is_an_error_with_stderr(monkeypatch, fake_run):
    monkeypatch.setattr(
        appcli.subprocess, "run", lambda argv, **kw: subprocess.CompletedProcess(argv, 2, "", "vault not open")
    )
    with pytest.raises(appcli.AppCliError, match="vault not open"):
        appcli.run("obsidian", ["x"])


@pytest.mark.parametrize("name", ["../etc/passwd", "Obsidian", "a b", "x;rm", "", "-h", "obsidian/../x"])
def test_bad_app_names_never_reach_which(monkeypatch, allowed, name):
    seen = []
    monkeypatch.setattr(appcli.shutil, "which", lambda n: seen.append(n))
    monkeypatch.setattr(appcli, "allowed_apps", lambda: [name])
    with pytest.raises(appcli.AppCliError):
        appcli.run(name, ["x"])
    assert seen == []


def test_unlisted_app_refused_even_if_installed(monkeypatch, fake_run):
    monkeypatch.setattr(appcli, "allowed_apps", lambda: ["joplin"])
    with pytest.raises(appcli.AppCliError):
        appcli.run("obsidian", ["x"])
    assert fake_run == []


def test_not_installed_is_a_clean_error(fake_run):
    with pytest.raises(appcli.AppCliError, match="not installed"):
        appcli.run("joplin", ["x"])


def test_timeout_becomes_error(monkeypatch, fake_run):
    def slow(argv, **kw):
        raise subprocess.TimeoutExpired(argv, 1)

    monkeypatch.setattr(appcli.subprocess, "run", slow)
    with pytest.raises(appcli.AppCliError, match="timed out"):
        appcli.run("obsidian", ["x"])


# ---------------------------------------------------------------- proposals


def test_proposal_rejects_unlisted_app_and_bad_args(db, user, allowed):
    with pytest.raises(ValidationError):
        propose(db, user, "run_app_cli", {"app": "gimp", "args": ["x"]}, "r", "t")
    with pytest.raises(ValidationError):
        propose(db, user, "run_app_cli", {"app": "obsidian", "args": ["a\x00b"]}, "r", "t")
    with pytest.raises(ValidationError):
        propose(db, user, "run_app_cli", {"app": "obsidian", "args": ["x"] * 100}, "r", "t")
    with pytest.raises(ValidationError):
        propose(db, user, "run_app_cli", {"app": "obsidian", "args": ["x" * 5000]}, "r", "t")


def test_app_cli_is_individual_only_high_risk_and_needs_level_3(db, user, fake_run):
    assert "run_app_cli" in INDIVIDUAL_ONLY
    p = propose(db, user, "run_app_cli", {"app": "obsidian", "args": ["note", "list"]}, "r", "t")
    assert p.risk_level.value == "high" and p.status == ProposalStatus.pending
    assert fake_run == [], "proposing must never run anything"
    decide(db, user, p, "approve")
    assert p.status == ProposalStatus.failed and fake_run == []  # default autonomy < 3
    user.autonomy_level = 3
    db.commit()
    p2 = propose(db, user, "run_app_cli", {"app": "obsidian", "args": ["note", "list"]}, "r", "t")
    decide(db, user, p2, "approve")
    assert p2.status == ProposalStatus.executed and len(fake_run) == 1


def test_modified_payload_is_revalidated(db, user, fake_run):
    user.autonomy_level = 3
    db.commit()
    p = propose(db, user, "run_app_cli", {"app": "obsidian", "args": ["note", "list"]}, "r", "t")
    with pytest.raises((ValueError, Exception)):  # noqa: B017
        decide(db, user, p, "modify", {"app": "gimp", "args": ["x"]})
    assert fake_run == []


def test_only_the_owner_can_execute(client, db, user, fake_run):
    with TestClient(app) as guest:
        guest.post(
            "/auth/register",
            json={"email": "g3@example.com", "password": "correct-horse-1", "display_name": "G"},
        )
    other = db.query(User).filter(User.email == "g3@example.com").one()
    other.autonomy_level = 3
    db.commit()
    p = propose(db, other, "run_app_cli", {"app": "obsidian", "args": ["x"]}, "r", "t")
    decide(db, other, p, "approve")
    assert p.status == ProposalStatus.failed and fake_run == []


def test_status_endpoint_exposes_app_clis(client, fake_run):
    body = client.get("/system/status").json()
    assert body["app_clis"]["enabled"] is True
    assert {a["name"] for a in body["app_clis"]["apps"]} == {"obsidian", "joplin"}
