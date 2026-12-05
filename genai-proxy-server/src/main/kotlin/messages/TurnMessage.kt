package com.genflowly.messages

/** A turn that failed on the proxy's side of the stream. The retrieval server's own turn
 *  errors (provider failures, attachments, runs) are coded in retrieval-server/graph/messages.py. */
enum class TurnMessage(override val english: String) : ServerMessage {
    TURN_FAILED("Generation failed"),
    TURN_RETRIEVAL_SERVER_ERROR("Retrieval server returned {status}"),
    TURN_CONNECTION_LOST("Connection to the retrieval server was lost mid-response."),
}
