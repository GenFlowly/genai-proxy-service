"""The response headers of a turn stream (the proxy's ResponseHeaders)."""
CONVERSATION_ID = "X-Conversation-Id"
MESSAGE_ID = "X-Message-Id"
RESPONSE_MESSAGE_ID = "X-Response-Message-Id"
AI_VENDOR = "X-Ai-Vendor"
INSTRUCTION_ID = "X-Instruction-Id"
INSTRUCTION_VERSION = "X-Instruction-Version"
ACCEL_BUFFERING = "X-Accel-Buffering"


def turn_headers(conversation_id: str, message_id: str, response_message_id: str, ai_vendor: str,
                 instruction_id: str = "", instruction_version: str = "") -> dict:
    headers = {
        CONVERSATION_ID: conversation_id,
        MESSAGE_ID: message_id,
        RESPONSE_MESSAGE_ID: response_message_id,
        AI_VENDOR: ai_vendor,
        "Cache-Control": "no-cache, no-transform",
        ACCEL_BUFFERING: "no",
    }
    if instruction_id:
        headers[INSTRUCTION_ID] = instruction_id
        if instruction_version:
            headers[INSTRUCTION_VERSION] = instruction_version
    return headers
