package com.genflowly.models

import com.genflowly.messages.ConversationMessage
import com.genflowly.messages.invalidInput
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Where a conversation or project lives: the Chat page, or the Mac app's
 * Build page (conversations of Code agents). Fixed at creation. Stored rows
 * carry `space = "build"` only in build; an absent attribute is chat, so
 * every row from before spaces is chat.
 */
@Serializable
enum class Space(val wire: String) {
    @SerialName("chat") CHAT("chat"),
    @SerialName("build") BUILD("build");

    companion object {
        /**
         * The space a request names ("chat" | "build"); absent or blank is chat.
         * @throws com.genflowly.messages.InvalidInputException (→ 400) SPACE_INVALID for anything else.
         */
        fun parse(value: String?): Space =
            if (value.isNullOrBlank()) CHAT
            else entries.find { it.wire == value } ?: invalidInput(ConversationMessage.SPACE_INVALID, "space" to value)

        /** The space a stored row's `space` attribute names. */
        fun ofStored(value: String?): Space = if (value == BUILD.wire) BUILD else CHAT
    }
}
