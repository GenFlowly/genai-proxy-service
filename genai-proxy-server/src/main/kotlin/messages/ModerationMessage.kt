package com.genflowly.messages

/** Refusals from the content filter and from blocks. CONTENT_BLOCKED and BLOCKED predate the
 *  other codes; app versions already installed read them on share. */
enum class ModerationMessage(override val english: String) : ServerMessage {
    CONTENT_BLOCKED("This can't be shared because it contains language that breaks our content rules."),
    MESSAGE_CONTENT_BLOCKED("This can't be posted because it contains language that breaks our content rules."),
    BLOCKED("You can't share with this user."),
}
