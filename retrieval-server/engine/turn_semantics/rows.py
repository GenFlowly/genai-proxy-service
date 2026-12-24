"""The Message and Conversation rows a turn writes, attribute for attribute as
the proxy writes them (ConversationRepository.messageItem), so the web and iOS
read a conversation the same whichever path wrote it. createdAt/updatedAt are
the storage's, as the proxy stamps them on write.

A message is a dict in the proxy's field names (Message.kt): messageId,
conversationId, customerId, client, role, text, systemPrompt, aiConfig
[{aiVendor, model, maxTokens?, thinkingLevel?}], previousMessageId,
instructionId, instructionVersion, sequence, and the optional attachments,
toolCallsJson, toolResultsJson, webSourcesJson, token counts, extraTokens,
costUsd, reasoningCostUsd, usageByModel [shares from cost.turn_cost],
activityJson, stopReason, errorJson, developerKeyId, contextSnapshot,
forkedFromMessageId.
"""
import json
from typing import Optional

_OPTIONAL_TEXT = ("toolCallsJson", "toolResultsJson", "webSourcesJson")
_TOKENS = ("inputTokens", "outputTokens", "totalTokens", "tokensReadFromCache", "tokensWrittenToCache",
           "reasoningTokens", "audioInputTokens", "audioOutputTokens")
_TRAILING_TEXT = ("activityJson", "stopReason", "errorJson", "developerKeyId", "learnedFactsJson")


def _ai_config(configs: list[dict]) -> list[dict]:
    out = []
    for config in configs:
        entry = {"aiVendor": config["aiVendor"], "model": config["model"]}
        if config.get("maxTokens") is not None:
            entry["maxTokens"] = config["maxTokens"]
        if config.get("thinkingLevel"):
            entry["thinkingLevel"] = config["thinkingLevel"]
        out.append(entry)
    return out


def _attachment(ref: dict) -> dict:
    out = {"attachmentId": ref["attachmentId"], "s3Key": ref["s3Key"], "mediaType": ref["mediaType"]}
    if ref.get("filename") is not None:
        out["filename"] = ref["filename"]
    return out


def usage_by_model_json(shares: list[dict]) -> str:
    """The shares as Message.usageByModelJson holds them (ModelCostShare)."""
    from turn_semantics.ids import vendor_name

    rows = []
    for share in shares:
        row = {"aiVendor": vendor_name(share["vendor"]), "model": share["model"]}
        for field, key in (("inputTokens", "input_tokens"), ("outputTokens", "output_tokens"),
                           ("tokensReadFromCache", "cache_read_tokens")):
            if share.get(key):
                row[field] = share[key]
        if share.get("cost_usd") is not None:
            row["costUsd"] = share["cost_usd"]
        rows.append(row)
    return json.dumps(rows, separators=(",", ":"))


def message_item(message: dict) -> dict:
    item = {
        "conversationId": message["conversationId"],
        "messageId": message["messageId"],
        "customerId": message["customerId"],
        "sequence": message.get("sequence") or 0,
        "client": message["client"],
        "aiConfig": _ai_config(message.get("aiConfig") or []),
        "role": message["role"],
        "text": message.get("text") or "",
        "systemPrompt": message.get("systemPrompt") or "",
        "previousMessageId": message.get("previousMessageId") or "",
        "instructionId": message.get("instructionId") or "",
        "instructionVersion": message.get("instructionVersion") or "",
    }
    if message.get("attachments"):
        item["attachments"] = [_attachment(a) for a in message["attachments"]]
    for field in _OPTIONAL_TEXT:
        if message.get(field) is not None:
            item[field] = message[field]
    for field in _TOKENS:
        if message.get(field) is not None:
            item[field] = message[field]
    if message.get("extraTokens"):
        item["extraTokens"] = dict(message["extraTokens"])
    for field in ("costUsd", "reasoningCostUsd"):
        if message.get(field) is not None:
            item[field] = message[field]
    if message.get("usageByModel"):
        item["usageByModelJson"] = usage_by_model_json(message["usageByModel"])
    for field in _TRAILING_TEXT:
        if message.get(field) is not None:
            item[field] = message[field]
    if message.get("contextSnapshot"):
        item["contextSnapshot"] = True
    if message.get("forkedFromMessageId") is not None:
        item["forkedFromMessageId"] = message["forkedFromMessageId"]
    return item


def error_json(error: Optional[dict]) -> Optional[str]:
    """Message.errorJson as the proxy writes it (errorJsonOf): {error, code?, params?, detail?}."""
    if not error:
        return None
    out = {"error": error["message"]}
    if error.get("code"):
        out["code"] = error["code"]
    if error.get("params"):
        out["params"] = {k: str(v) for k, v in error["params"].items()}
    if error.get("detail"):
        out["detail"] = error["detail"]
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))
