"""Projects grouping conversations in the history sidebar (ProjectService):
CustomerProjects rows {projectId, name, space?, createdAt, updatedAt}. A
project is in one space for life; its conversations are of that space.
Deleting a project unassigns its conversations and never deletes them."""
import uuid
from typing import Optional

from items import common
from items.common import Refused

TABLE = "CustomerProjects"
MAX_NAME_LENGTH = 100
_PAGE_KEYS = ("projectId",)


def project_of(row: dict) -> dict:
    """Project as the proxy serializes it."""
    return {"projectId": row["projectId"], "name": row.get("name") or "", "createdAt": row.get("createdAt") or "",
            "updatedAt": row.get("updatedAt") or "", "space": common.space_of(row)}


def valid_name(value) -> str:
    if not isinstance(value, str):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    name = value.strip()
    if not name:
        raise Refused(400, "PROJECT_NAME_BLANK")
    if len(name) > MAX_NAME_LENGTH:
        raise Refused(400, "PROJECT_NAME_TOO_LONG", max=MAX_NAME_LENGTH)
    return name


def get(storage, account_id: str, project_id: str) -> Optional[dict]:
    return storage.get_item(account_id, TABLE, {"projectId": project_id}) if project_id else None


def names(storage, account_id: str) -> dict[str, str]:
    return {r["projectId"]: r.get("name") for r in storage.query(account_id, TABLE)}


def create(storage, account_id: str, body) -> dict:
    """POST /project {name, space?}."""
    if not isinstance(body, dict):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    space = common.parse_space(body.get("space"))
    name = valid_name(body.get("name"))
    stamp = common.now_iso()
    row = {"projectId": str(uuid.uuid4()), "name": name, "createdAt": stamp, "updatedAt": stamp,
           **common.space_fields(space)}
    storage.put_item(account_id, TABLE, row)
    return project_of(row)


def listing(storage, account_id: str, *, space: str, page_size=None, cursor=None) -> dict:
    """GET /projects?space=: the whole list newest-updated first; with pageSize, a chunk in projectId order."""
    rows = [r for r in storage.query(account_id, TABLE) if common.space_of(r) == space]
    if page_size is None:
        return {"projects": [project_of(r) for r in sorted(rows, key=lambda r: r.get("updatedAt") or "", reverse=True)],
                "lastEvaluatedKey": None}
    chunk, next_key = common.page(rows, _PAGE_KEYS, common.page_size(page_size, 50, 100), cursor, descending=False)
    return {"projects": [project_of(r) for r in chunk], "lastEvaluatedKey": next_key}


def rename(storage, account_id: str, project_id: Optional[str], body) -> dict:
    """POST /project/rename?projectId= {name}."""
    if not project_id:
        raise common.missing("projectId")
    name = valid_name((body or {}).get("name") if isinstance(body, dict) else None)
    if get(storage, account_id, project_id) is None:
        raise Refused(404, "PROJECT_NOT_FOUND")
    storage.update_item(account_id, TABLE, {"projectId": project_id}, {"name": name, "updatedAt": common.now_iso()})
    return common.STATUS_SUCCESS


def delete(storage, account_id: str, project_id: Optional[str]) -> dict:
    """DELETE /project?projectId=: its conversations leave it first, then the row goes."""
    from items import conversations, coding_preferences

    if not project_id:
        raise common.missing("projectId")
    project = get(storage, account_id, project_id)
    if project is None:
        raise Refused(404, "PROJECT_NOT_FOUND")
    for row in storage.query(account_id, conversations.TABLE):
        if row.get("projectId") == project_id:
            conversations.set_fields(storage, account_id, row["conversationId"], {"projectId": None})
    coding_preferences.forget(storage, account_id, "project", project_id)
    storage.delete_item(account_id, TABLE, {"projectId": project_id})
    common.tombstone(storage, account_id, TABLE, project_id, space=common.space_of(project))
    return common.STATUS_SUCCESS
