package com.genflowly.messages

enum class ConversationMessage(override val english: String) : ServerMessage {
    CONVERSATION_DELETE_FORBIDDEN("Customer {customerId} cannot delete conversation {conversationId}"),
    CONVERSATION_RENAME_FORBIDDEN("Customer {customerId} cannot rename conversation {conversationId}"),
    CONVERSATION_PIN_FORBIDDEN("Customer {customerId} cannot pin conversation {conversationId}"),
    CONVERSATION_UNPIN_FORBIDDEN("Customer {customerId} cannot unpin conversation {conversationId}"),
    CONVERSATION_ASSIGN_PROJECT_FORBIDDEN("Customer {customerId} cannot assign-project conversation {conversationId}"),
    CONVERSATION_UNASSIGN_PROJECT_FORBIDDEN("Customer {customerId} cannot unassign-project conversation {conversationId}"),
    CONVERSATION_SHARE_FORBIDDEN("Customer {customerId} cannot share conversation {conversationId}"),
    CONVERSATION_UNSHARE_FORBIDDEN("Customer {customerId} cannot unshare conversation {conversationId}"),
    CONVERSATION_LIST_SHARES_FORBIDDEN("Customer {customerId} cannot list-shares conversation {conversationId}"),
    CONVERSATION_WRITE_FORBIDDEN("You can read this chat but not add to it."),
    CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED("Conversation not found or access denied"),
    CONVERSATION_NOT_FOUND("Conversation not found"),
    CONVERSATION_MESSAGE_NOT_FOUND("Message {messageId} not found in conversation {conversationId}"),
    CONVERSATION_ARCHIVED_SHARE("Cannot share an archived conversation"),
    SPACE_INVALID("Unknown space {space}. Use chat or build."),
    AGENT_NOT_IN_CONVERSATION_SPACE("This agent can't be used in this chat. Code agents run on the Build page in Unbiase Code; other agents run in Chat."),
    /** Past what the server reads at once ([com.genflowly.config.ConversationLimits]). */
    CONVERSATION_TOO_LARGE("This chat is too long to open here. If it's yours, it still opens in Unbiase Code on your Mac. To keep going, start a new chat."),
    CONVERSATION_FULL("This chat has reached its maximum length. Start a new chat to keep going."),
    /** One prompt with as many replies as a page of the conversation may show ([com.genflowly.config.ConversationLimits.turnBytes]). */
    CONVERSATION_TURN_FULL("This message can't take another reply. Send it again as a new message."),
    /** Shown in place of a reply that a page of the conversation has no room for. */
    CONVERSATION_REPLY_TOO_LARGE("This part of the chat is too large to show."),
    /** A copy that takes more than a fork may, however long one waits. */
    CONVERSATION_FORK_TOO_LARGE("This chat is too long to fork from here. Fork it from an earlier response instead."),
    CONVERSATION_DELETED("This chat was deleted. Start a new chat to keep going."),
    CONVERSATION_FORK_LIMIT("You've copied a lot of long chats in a short time. Try again in {minutes} minutes."),
    /** A `cursor` that is none of this conversation's; the apps load the conversation anew. */
    CONVERSATION_CURSOR_INVALID("These messages can't be loaded. Open the chat again."),
    CONVERSATION_OPENS_IN_MAC_APP("Open in Unbiase Code."),
}
