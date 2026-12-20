"""Apple Notes + reading Reminders/Calendar back in. osascript is always faked."""

from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.models import ActionProposal, User
from app.models.enums import ProposalStatus
from app.services.integrations import apple
from app.services.proposals.service import decide, propose

US, RS = "\x1f", "\x1e"


@pytest.fixture
def client():
    with TestClient(app) as c:
        r = c.post(
            "/auth/register",
            json={"email": "ax@example.com", "password": "correct-horse-1", "display_name": "AX"},
        )
        assert r.status_code in (200, 201), r.text
        yield c


@pytest.fixture
def user(client, db) -> User:
    return db.query(User).filter(User.email == "ax@example.com").one()


@pytest.fixture
def osa(monkeypatch):
    """Fake osascript: records (script, args) and returns whatever `reply[0]` holds."""
    calls, reply = [], [""]
    monkeypatch.setattr(apple, "_require_enabled", lambda: None)
    monkeypatch.setattr(apple, "_osascript", lambda script, args: (calls.append((script, args)), reply[0])[1])
    return calls, reply


# ----------------------------------------------------------------- Notes


def test_note_body_is_escaped_html_passed_as_argv(osa):
    calls, reply = osa
    reply[0] = "x-coredata://note/1"
    apple.create_note(title="<b>Plan</b> & more", body='line1\n<script>alert("x")</script>')
    script, args = calls[0]
    assert "<script>" not in script, "user text must never be in the script source"
    assert args[0] == "<b>Plan</b> & more"  # plain-text name
    assert "&lt;script&gt;" in args[1] and "<script>" not in args[1]
    assert "<br>" in args[1]  # newline preserved


def test_note_proposal_is_inert_until_approved_then_creates(db, user, osa):
    calls, reply = osa
    reply[0] = "note-id"
    p = propose(db, user, "create_apple_note", {"title": "Idea", "body": "Do the thing"}, "r", "t")
    assert p.status == ProposalStatus.pending and calls == []
    decide(db, user, p, "approve")
    assert p.status == ProposalStatus.executed and len(calls) == 1


def test_note_proposal_rejects_blank_title(db, user):
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        propose(db, user, "create_apple_note", {"title": "", "body": "x"}, "r", "t")


# ----------------------------------------------------------------- reading back


def test_list_reminders_parses_hostile_titles_and_empty_trailing_due(osa):
    calls, reply = osa
    reply[0] = (
        f"r1{US}Buy milk\twith tab\nand newline{US}2026-11-05T09:30:00{RS}"
        f"r2{US}No due date{US}{RS}"
    ).strip()  # _run strips whitespace, which includes \x1e/\x1f at the very end
    got = apple.list_reminders(limit=10)
    assert [r["id"] for r in got] == ["r1", "r2"]
    assert got[0]["title"] == "Buy milk\twith tab\nand newline"
    assert got[0]["due_at"].startswith("2026-11-05T09:30")
    assert got[1]["due_at"] is None, "a missing trailing field must not drop the row"
    assert calls[0][1][0] == "Reminders" and calls[0][1][1] == "10"


def test_list_reminders_ignores_garbage_rows(osa):
    _, reply = osa
    reply[0] = f"{RS}justone{RS}ok{US}T{US}{RS}"
    assert [r["id"] for r in apple.list_reminders()] == ["ok"]


def test_list_events_window_and_cap(osa):
    calls, reply = osa
    reply[0] = f"e1{US}Standup{US}2026-11-05T09:00:00{US}2026-11-05T09:15:00"
    start = datetime(2026, 11, 5, 0, 0).astimezone()
    got = apple.list_events(start=start, end=datetime(2026, 11, 6, 0, 0).astimezone(), limit=500)
    assert got[0]["title"] == "Standup"
    args = calls[0][1]
    assert args[0] == "Calendar" and args[1:4] == ["2026", "11", "5"]
    assert int(args[-1]) <= 200, "limit is capped"


def test_scripts_compile(tmp_path):
    import shutil
    import subprocess
    import sys

    if sys.platform != "darwin" or not shutil.which("osacompile"):
        pytest.skip("needs macOS osacompile")
    bad = subprocess.run(
        ["osacompile", "-e", "tell application \"Notes\" to make new note with properties {",
         "-o", str(tmp_path / "bad.scpt")], capture_output=True, text=True, check=False,
    )
    assert bad.returncode != 0, "sanity: osacompile must reject broken AppleScript"
    for name in ("NOTE_SCRIPT", "LIST_REMINDERS_SCRIPT", "LIST_EVENTS_SCRIPT"):
        proc = subprocess.run(
            ["osacompile", "-e", getattr(apple, name), "-o", str(tmp_path / f"{name}.scpt")],
            capture_output=True, text=True, check=False,
        )
        assert proc.returncode == 0, f"{name}: {proc.stderr}"


# ----------------------------------------------------------------- routes


def test_routes_are_owner_only(client, osa, monkeypatch):
    calls, reply = osa
    reply[0] = ""
    assert client.get("/apple/reminders").status_code == 200  # first account = owner
    with TestClient(app) as guest:
        guest.post(
            "/auth/register",
            json={"email": "g2@example.com", "password": "correct-horse-1", "display_name": "G"},
        )
        n = len(calls)
        assert guest.get("/apple/reminders").status_code == 403
        assert guest.get("/apple/events").status_code == 403
        assert guest.post("/apple/reminders/import").status_code == 403
        assert len(calls) == n, "a non-owner must never reach osascript"


def test_routes_503_when_apple_is_off(client, monkeypatch):
    def boom(*a, **k):
        raise apple.AppleUnavailable("off")

    monkeypatch.setattr(apple, "list_reminders", boom)
    assert client.get("/apple/reminders").status_code == 503


def test_import_creates_inert_task_proposals_once(client, db, user, monkeypatch):
    items = [
        {"id": "r1", "title": "Call bank", "due_at": None},
        {"id": "r2", "title": "Send invoice", "due_at": "2026-11-06T10:00:00+07:00"},
    ]
    monkeypatch.setattr(apple, "list_reminders", lambda **k: items)
    r = client.post("/apple/reminders/import")
    assert r.status_code == 200 and r.json()["proposed"] == 2
    props = db.query(ActionProposal).filter(ActionProposal.action_type == "create_task").all()
    assert len(props) == 2 and all(p.status == ProposalStatus.pending for p in props)
    again = client.post("/apple/reminders/import").json()
    assert again["proposed"] == 0 and again["skipped"] == 2
