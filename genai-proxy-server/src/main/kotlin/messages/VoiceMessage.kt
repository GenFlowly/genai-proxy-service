package com.genflowly.messages

/** Starting a voice session: the client-secret route and the voice WebSocket's session.init. */
enum class VoiceMessage(override val english: String) : ServerMessage {
    VOICE_MODEL_AND_INSTRUCTIONS_REQUIRED("model and instructions are required"),
    VOICE_NO_OPENAI_KEY("No OpenAI API key stored for this account — store one before minting voice client secrets."),
    VOICE_CLIENT_SECRET_FAILED("Failed to mint client secret"),
    VOICE_AI_DATA_CONSENT_REQUIRED("Agree to how your data is shared in the app to continue."),
    VOICE_INIT_NOT_TEXT("Expected a session.init text frame"),
    VOICE_INIT_NOT_JSON("session.init is not valid JSON"),
    VOICE_INIT_NOT_FIRST("First message must be session.init"),
    VOICE_VENDOR_UNSUPPORTED("Unsupported voice vendor: '{vendor}' (use OPENAI or GEMINI; CLAUDE has no realtime voice API)"),
    VOICE_AGENT_NOT_FOUND("Agent '{agentId}' not found."),
    VOICE_NO_API_KEY("No API key stored for {vendor}"),
    VOICE_CONVERSATION_UNUSABLE("Cannot use conversation"),
    VOICE_WEBHOOK_DISABLED("Voice call webhooks aren't available."),
    VOICE_WEBHOOK_URL_REFUSED("The webhook URL must be https on a public host name ({reason})."),
    VOICE_WEBHOOK_SECRET_INVALID("The webhook secret must be 1 to {max} printable characters without spaces."),
}
