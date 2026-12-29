"""Attachments on the Mac (UA-622): the proxy's upload and view routes, with
same-origin URLs on the app scheme in place of presigned S3 ones, and the
bytes in the blobs folder under the cloud's own key,
customers/<partition>/attachments/<attachmentId>, so a key means the same on
the Mac and in the cloud and a generated file (generate_pdf) lands beside the
uploads.

  POST /api/v1/attachments                      {fileName, mediaType?, sizeBytes}
       -> {attachmentId, s3Key, mediaType, uploadUrl}
  PUT  /api/v1/attachments/{id}/content         the bytes, Content-Type = the answer's mediaType
  GET  /api/v1/attachments/url?attachmentId=    {attachmentId, url}
  GET  /api/v1/attachments/{id}/content         the bytes

The media type is normalised as the proxy does (Attachment.kt): a passive
image type or application/pdf is kept, anything else is
application/octet-stream. A PDF is capped at 10 MiB when declared and again
when its bytes come; images are not capped. An upload URL is good for one
upload within UPLOAD_TTL_SEC of its presign, as a presigned PUT is.
"""
import asyncio
import re
import time
import uuid
from typing import Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from hosts.mac import at_work
from hosts.mac.blobs import DEFAULT_MEDIA_TYPE, PDF_MEDIA_TYPE, sniff
from hosts.mac.identity import identity_of
from hosts.mac.sync import blobs as blob_sync

router = APIRouter(prefix="/api/v1")

MAX_PDF_SIZE_BYTES = 10 * 1024 * 1024
MAX_ATTACHMENTS_PER_MESSAGE = 10
MAX_PDFS_PER_MESSAGE = 5
UPLOAD_TTL_SEC = 15 * 60
_RESTRICTED = re.compile(r"^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$")
_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

# Presigned uploads not yet made: (partition, attachment id) -> (media type, expiry).
_pending: dict[tuple[str, str], tuple[str, float]] = {}


def message(status: int, code: str, **params) -> JSONResponse:
    return JSONResponse({"code": code, **({"params": {k: str(v) for k, v in params.items()}} if params else {})},
                        status_code=status)


def _canonical(raw) -> str:
    return (raw if isinstance(raw, str) else "").split(";")[0].strip().lower()


def normalize_media_type(raw) -> str:
    """normalizeAttachmentMediaType: a passive image type or a PDF, else octet-stream."""
    candidate = _canonical(raw)
    if candidate == PDF_MEDIA_TYPE:
        return PDF_MEDIA_TYPE
    passive = bool(_RESTRICTED.match(candidate)) and candidate.startswith("image/") \
        and "svg" not in candidate and not candidate.endswith("+xml")
    return candidate if passive else DEFAULT_MEDIA_TYPE


def kind_of(media_type) -> str:
    """attachmentKind: pdf, image (images, octet-stream and blank) or unknown."""
    candidate = _canonical(media_type)
    if candidate == PDF_MEDIA_TYPE:
        return "pdf"
    if not candidate or candidate.startswith("image/") or candidate == DEFAULT_MEDIA_TYPE:
        return "image"
    return "unknown"


def attachment_key(partition: str, attachment_id: str) -> str:
    """attachmentS3Key: the same key as in the cloud."""
    return f"customers/{partition}/attachments/{attachment_id}"


def _blobs():
    import ports

    return ports.installed("blobs")


def _head(key: str) -> Optional[tuple[int, str]]:
    """The stored blob's size and the type its bytes say, as S3's HEAD gives them; None when it isn't there."""
    blobs = _blobs()
    size = blobs.size(key)
    if size is None:
        return None
    return size, sniff(blobs.read(key, 0, 15) if size else b"")


async def _head_or_fetch(partition: str, key: str) -> Optional[tuple[int, str]]:
    """The blob here, or brought down first when a pull named it and this Mac lacks it (sync/blobs.py)."""
    head = await asyncio.to_thread(_head, key)
    if head is None and await blob_sync.fetch(partition, key):
        head = await asyncio.to_thread(_head, key)
    return head


def _forget_expired(now: float) -> None:
    for pending, (_, expires) in list(_pending.items()):
        if expires <= now:
            _pending.pop(pending, None)


@router.post("/attachments")
async def create_upload(request: Request):
    ident = identity_of(request)
    try:
        body = await request.json()
    except ValueError:
        body = None
    size = body.get("sizeBytes") if isinstance(body, dict) else None
    if not isinstance(body, dict) or not isinstance(body.get("fileName"), str) or not isinstance(size, int) \
            or isinstance(size, bool):
        return message(400, "ATTACHMENT_INVALID")
    if size < 1:
        return message(400, "ATTACHMENT_SIZE_TOO_SMALL")
    media_type = normalize_media_type(body.get("mediaType"))
    if media_type == PDF_MEDIA_TYPE and size > MAX_PDF_SIZE_BYTES:
        return message(400, "ATTACHMENT_UPLOAD_PDF_TOO_LARGE", maxMb=MAX_PDF_SIZE_BYTES // (1024 * 1024))
    attachment_id = str(uuid.uuid4())
    now = time.time()
    _forget_expired(now)
    _pending[(ident.partition, attachment_id)] = (media_type, now + UPLOAD_TTL_SEC)
    return {"attachmentId": attachment_id, "s3Key": attachment_key(ident.partition, attachment_id),
            "mediaType": media_type, "uploadUrl": f"/api/v1/attachments/{attachment_id}/content"}


@router.put("/attachments/{attachment_id}/content")
async def upload(attachment_id: str, request: Request):
    ident = identity_of(request)
    now = time.time()
    _forget_expired(now)
    pending = _pending.get((ident.partition, attachment_id))
    # As a presigned PUT: only the URL this partition was given, once, with the type bound into it.
    if pending is None or _canonical(request.headers.get("content-type")) != pending[0]:
        return message(403, "ATTACHMENT_INVALID")
    with at_work.call(ident.partition) as call:
        data = await request.body()
        if not data:
            return message(400, "ATTACHMENT_SIZE_TOO_SMALL")
        if pending[0] == PDF_MEDIA_TYPE and len(data) > MAX_PDF_SIZE_BYTES:
            return message(400, "ATTACHMENT_UPLOAD_PDF_TOO_LARGE", maxMb=MAX_PDF_SIZE_BYTES // (1024 * 1024))
        call.writes()
        _pending.pop((ident.partition, attachment_id), None)
        await asyncio.to_thread(_blobs().write, attachment_key(ident.partition, attachment_id), data, pending[0])
    return Response(status_code=200)


@router.get("/attachments/url")
async def view_url(request: Request, attachmentId: Optional[str] = None):
    ident = identity_of(request)
    if not attachmentId or not _ID.match(attachmentId):
        return message(404, "ATTACHMENT_NOT_FOUND")
    if await _head_or_fetch(ident.partition, attachment_key(ident.partition, attachmentId)) is None:
        return message(404, "ATTACHMENT_NOT_FOUND")
    return {"attachmentId": attachmentId, "url": f"/api/v1/attachments/{attachmentId}/content"}


@router.get("/attachments/{attachment_id}/content")
async def content(attachment_id: str, request: Request):
    ident = identity_of(request)
    if not _ID.match(attachment_id):
        return message(404, "ATTACHMENT_NOT_FOUND")
    key = attachment_key(ident.partition, attachment_id)
    head = await _head_or_fetch(ident.partition, key)
    if head is None:
        return message(404, "ATTACHMENT_NOT_FOUND")
    data = await asyncio.to_thread(_blobs().read, key)
    media_type = head[1]
    disposition = "inline" if media_type != DEFAULT_MEDIA_TYPE else "attachment"
    return Response(data, media_type=media_type, headers={
        "Content-Disposition": f'{disposition}; filename="{attachment_id}"',
        "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600",
        "Content-Security-Policy": "default-src 'none'; sandbox",
    })


def owned_key(partition: str, key) -> bool:
    """Whether key is one of the partition's own attachment keys, as the proxy's validator checks."""
    return isinstance(key, str) and key.startswith(f"customers/{partition}/") and ".." not in key.split("/")


async def fetch_for_turn(prompt: dict, partition: str) -> None:
    """Before check_turn: an attachment of the turn's this Mac lacks but a pull named comes down
    first (sync/blobs.py), so a turn on a pulled conversation finds its files here."""
    for ref in prompt.get("attachments") or []:
        key = ref.get("s3Key") if isinstance(ref, dict) else None
        if owned_key(partition, key) and await asyncio.to_thread(_blobs().size, key) is None:
            await blob_sync.fetch(partition, key)


def check_turn(prompt: dict, partition: str) -> None:
    """GenerationRequestValidator.validateAttachments for the turn's own
    attachments: the counts, the account's own keys, an accepted kind, the
    bytes uploaded, and a PDF really a PDF within 10 MiB."""
    from turn_semantics.turn import TurnRefused

    refs = [ref for ref in prompt.get("attachments") or [] if isinstance(ref, dict)]
    if not refs:
        return
    if len(refs) > MAX_ATTACHMENTS_PER_MESSAGE:
        raise TurnRefused(400, "GENERATION_TOO_MANY_ATTACHMENTS", max=MAX_ATTACHMENTS_PER_MESSAGE)
    if sum(1 for ref in refs if kind_of(ref.get("mediaType")) == "pdf") > MAX_PDFS_PER_MESSAGE:
        raise TurnRefused(400, "GENERATION_TOO_MANY_PDFS", max=MAX_PDFS_PER_MESSAGE)
    for ref in refs:
        attachment_id = str(ref.get("attachmentId") or "")
        key = ref.get("s3Key")
        if not owned_key(partition, key):
            raise TurnRefused(400, "GENERATION_ATTACHMENT_NOT_OWNED", attachmentId=attachment_id)
        kind = kind_of(ref.get("mediaType"))
        if kind == "unknown":
            raise TurnRefused(400, "GENERATION_ATTACHMENT_TYPE_UNSUPPORTED", attachmentId=attachment_id,
                              mediaType=str(ref.get("mediaType"))[:100])
        try:
            head = _head(key)
        except ValueError:
            head = None
        if head is None:
            raise TurnRefused(400, "GENERATION_ATTACHMENT_NOT_UPLOADED", attachmentId=attachment_id)
        if kind == "pdf":
            if head[1] != PDF_MEDIA_TYPE:
                raise TurnRefused(400, "GENERATION_ATTACHMENT_NOT_PDF", attachmentId=attachment_id, contentType=head[1])
            if head[0] > MAX_PDF_SIZE_BYTES:
                raise TurnRefused(400, "GENERATION_PDF_TOO_LARGE", attachmentId=attachment_id,
                                  maxMb=MAX_PDF_SIZE_BYTES // (1024 * 1024))
