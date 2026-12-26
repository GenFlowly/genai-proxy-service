"""An attachment the engine reads from S3 for a turn must be the signed
customer's own (UA-718): its key sits under customers/<customer_id>/, where
the proxy writes them (models/Attachment.kt), and has no empty or dot
segment. The current turn's attachments and tool-result images are checked,
as the proxy's GenerationRequestValidator checks them; history attachments
come from the stored conversation, not from the request."""
from fastapi import HTTPException

PREFIX = "customers/"
NOT_OWNED = "GENERATION_ATTACHMENT_NOT_OWNED"
TOOL_IMAGE_NOT_OWNED = "GENERATION_TOOL_RESULT_IMAGE_NOT_OWNED"


def owned(customer_id: str, key) -> bool:
    if not isinstance(key, str) or not customer_id or "/" in customer_id:
        return False
    prefix = f"{PREFIX}{customer_id}/"
    if not key.startswith(prefix) or len(key) == len(prefix):
        return False
    return all(segment not in ("", ".", "..") for segment in key.split("/"))


def refused_code(customer_id: str, attachment_keys, tool_image_keys) -> str | None:
    """The code to refuse with, or None when every key is the customer's."""
    if any(not owned(customer_id, key) for key in attachment_keys):
        return NOT_OWNED
    if any(key is not None and not owned(customer_id, key) for key in tool_image_keys):
        return TOOL_IMAGE_NOT_OWNED
    return None


def refuse_unowned(customer_id: str, attachment_keys, tool_image_keys) -> None:
    code = refused_code(customer_id, attachment_keys, tool_image_keys)
    if code is not None:
        raise HTTPException(status_code=403, detail={"code": code})


def request_keys(req) -> tuple[list, list]:
    """The S3 keys a RetrieveRequest or RunRequest names for its own turn."""
    attachments = [ref.s3_key for ref in req.raw_data.images] + [ref.s3_key for ref in req.raw_data.files]
    tool_images = [image.s3_key for result in req.tool_results for image in result.images]
    return attachments, tool_images


def turn_body_keys(body: dict) -> tuple[list, list]:
    """The S3 keys a relayed turn request (the web app's body) names for its own turn."""
    prompt = body.get("prompt") if isinstance(body.get("prompt"), dict) else {}
    attachments = [ref.get("s3Key") for ref in prompt.get("attachments") or []
                   if isinstance(ref, dict) and ref.get("s3Key") is not None]
    tool_images = [image.get("s3Key") for result in body.get("toolResults") or [] if isinstance(result, dict)
                   for image in result.get("images") or [] if isinstance(image, dict)]
    return attachments, tool_images
