"""Reading Apple Reminders / Calendar back into SecondBrain (read-only, owner-only).

The Mac's Reminders and Calendar belong to whoever uses this Mac, so — like the PMAX
bridge — only the instance owner can read them. Importing never creates tasks directly:
each reminder becomes an inert `create_task` proposal the user approves.
"""

from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import select
from sqlalchemy.orm import Session as OrmSession

from app.api.deps import get_current_user, is_instance_owner
from app.api.routes.system import _require_same_origin
from app.core.db import get_db
from app.models import ActionProposal, User
from app.services.integrations import apple
from app.services.proposals.service import propose

router = APIRouter(tags=["apple"])

IMPORT_CAP = 20


def _owner(db: OrmSession, user: User) -> None:
    if not is_instance_owner(db, user):
        raise HTTPException(403, "Only the instance owner can read this Mac's Reminders/Calendar")


@router.get("/apple/reminders")
def reminders(
    list_name: str = Query("Reminders", alias="list", max_length=100),
    limit: int = Query(50, ge=1, le=apple.MAX_READ),
    user: User = Depends(get_current_user),
    db: OrmSession = Depends(get_db),
):
    _owner(db, user)
    try:
        return {"items": apple.list_reminders(list_name=list_name, limit=limit)}
    except apple.AppleUnavailable as exc:
        raise HTTPException(503, f"Apple unavailable: {exc}") from exc


@router.get("/apple/events")
def events(
    days: int = Query(7, ge=1, le=60),
    limit: int = Query(100, ge=1, le=apple.MAX_READ),
    user: User = Depends(get_current_user),
    db: OrmSession = Depends(get_db),
):
    _owner(db, user)
    start = datetime.now(UTC)
    try:
        items = apple.list_events(start=start, end=start + timedelta(days=days), limit=limit)
    except apple.AppleUnavailable as exc:
        raise HTTPException(503, f"Apple unavailable: {exc}") from exc
    return {"items": items}


@router.post("/apple/reminders/import")
def import_reminders(
    request: Request, user: User = Depends(get_current_user), db: OrmSession = Depends(get_db)
):
    """Turn open Apple reminders into pending task proposals (each reminder once)."""
    _owner(db, user)
    _require_same_origin(request)
    try:
        items = apple.list_reminders(limit=IMPORT_CAP)
    except apple.AppleUnavailable as exc:
        raise HTTPException(503, f"Apple unavailable: {exc}") from exc
    seen = {
        (ev or {}).get("apple_reminder_id")
        for ev in db.execute(
            select(ActionProposal.evidence).where(
                ActionProposal.user_id == user.id, ActionProposal.action_type == "create_task"
            )
        ).scalars()
    }
    proposed = skipped = 0
    for item in items:
        if item["id"] in seen or not item["title"].strip():
            skipped += 1
            continue
        propose(
            db, user, "create_task",
            {"title": item["title"][:300], "description": "Imported from Apple Reminders"
             + (f" (due {item['due_at']})" if item["due_at"] else "")},
            reason="Open reminder on your Mac", proposed_by="apple-import",
            evidence={"apple_reminder_id": item["id"]},
        )
        proposed += 1
    return {"proposed": proposed, "skipped": skipped}
