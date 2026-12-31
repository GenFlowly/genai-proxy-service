"""What the models of a request without a stream answered, for both hosts' /generate-text.

Once the first model's run has started, the request is answered with a result per model, whatever
becomes of each: the runs are paid for, and the proxy has a request that fails run again. A model that
was refused or whose run failed has the proxy's result of one that failed beside others
(GenerateTextResponse): its `error` {error, code, params} and no messageId."""
import json
import logging
from typing import Awaitable, Callable, Optional

from turn_semantics import ids, rows
from turn_semantics import turn as turns

logger = logging.getLogger(__name__)

# The proxy's English of the codes that one model of a request can fail with after another was run.
ENGLISH = {
    "INTERNAL_ERROR": "Internal server error",
    "TURN_FAILED": "Generation failed",
    "GENERATION_NO_AI_VENDOR": "At least one AI vendor must be provided",
    "GENERATION_FIELD_TOO_LONG": "{field} can be at most {max} characters.",
    "GENERATION_MESSAGE_TOO_LONG": "This message is too long. Shorten it, or attach the text as a file.",
    "GENERATION_MESSAGE_TOO_LARGE_FOR_MODEL": "This message is too long for {model} to read at once. Shorten it or attach less.",
    "CONVERSATION_WRITE_FORBIDDEN": "You can read this chat but not add to it.",
    "CONVERSATION_DELETED": "This chat was deleted. Start a new chat to keep going.",
}


def _error(code: str, params: Optional[dict] = None) -> dict:
    from graph import messages

    english = ENGLISH.get(code) or messages.ENGLISH.get(code) or code
    for name, value in (params or {}).items():
        english = english.replace("{" + name + "}", str(value))
    return {"error": english, "code": code, **({"params": params} if params else {})}


def _refused(config, conversation_id: str, error: dict) -> dict:
    vendor = config.get("aiVendor") if isinstance(config, dict) else None
    return {"text": error["error"], "aiVendor": ids.vendor_name(vendor) if isinstance(vendor, str) else None,
            "conversationId": conversation_id, "messageId": None, "error": error}


def _answered(turn: turns.Turn, outcome: dict) -> dict:
    usage = outcome["usage"]
    result = {"text": outcome["text"], "aiVendor": turn.ai_vendor, "conversationId": turn.conversation_id,
              "messageId": turn.response_message_id, "inputTokens": usage.get("input_tokens"),
              "outputTokens": usage.get("output_tokens"), "totalTokens": usage.get("total_tokens")}
    if outcome["error"] or outcome["status"] != "ok":
        error = {**_error("TURN_FAILED"), **json.loads(rows.error_json(outcome["error"]) or "{}")}
        return {**result, "text": outcome["text"] or error["error"], "messageId": None, "error": error}
    return result if outcome["saved"] else {**result, "code": turns.REPLY_NOT_SAVED["code"]}


async def answers(store: turns.TurnStore, first: turns.Turn, body: dict, others: list,
                  start: Callable[[dict, dict, turns.Turn], Awaitable[turns.Turn]]) -> list[dict]:
    """A result per model, in the order asked for: `first`, whose run has started, then each of `others`, the
    configs that `start(body, config, first)` starts one after another in the same conversation. Never raises."""
    results = [_answered(first, await turns.finalized(store, first))]
    body = {**body, "conversationId": first.conversation_id}
    for config in others:
        try:
            turn = await start(body, config, first)
        except turns.TurnRefused as e:
            results.append(_refused(config, first.conversation_id, _error(e.code, e.params)))
        except Exception:
            logger.exception("One of the models of request %s was not run", first.run_id)
            results.append(_refused(config, first.conversation_id, _error("INTERNAL_ERROR")))
        else:
            results.append(_answered(turn, await turns.finalized(store, turn)))
    return results
