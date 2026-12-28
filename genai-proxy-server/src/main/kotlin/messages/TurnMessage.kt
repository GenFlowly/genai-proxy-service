package com.genflowly.messages

/** A turn that failed on the proxy's side of the stream. The retrieval server's own turn
 *  errors (provider failures, attachments, runs) are coded in genai-engine/graph/messages.py. */
enum class TurnMessage(override val english: String) : ServerMessage {
    TURN_FAILED("Generation failed"),
    TURN_RETRIEVAL_SERVER_ERROR("Retrieval server returned {status}"),
    TURN_CONNECTION_LOST("Connection to the retrieval server was lost mid-response."),

    /** The reply is whole on the screen and stored nowhere. The engine's turns end with it too (turn_semantics/turn.py). */
    TURN_REPLY_NOT_SAVED("This response couldn't be saved. Copy it if you want to keep it: it won't be here the next time you open this chat."),
}
