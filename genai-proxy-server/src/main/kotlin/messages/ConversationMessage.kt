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
    CONVERSATION_WRITE_FORBIDDEN("Customer {customerId} cannot write to conversation {conversationId}"),
    CONVERSATION_NOT_FOUND_OR_ACCESS_DENIED("Conversation not found or access denied"),
    CONVERSATION_NOT_FOUND("Conversation not found"),
    CONVERSATION_MESSAGE_NOT_FOUND("Message {messageId} not found in conversation {conversationId}"),
    CONVERSATION_ARCHIVED_SHARE("Cannot share an archived conversation"),
    SPACE_INVALID("Unknown space {space}. Use chat or build."),
    AGENT_NOT_IN_CONVERSATION_SPACE("This agent can't be used in this chat. Code agents run on the Build page in Unbiase Code; other agents run in Chat."),
    CONVERSATION_OPENS_IN_MAC_APP("Open in Unbiase Code."),
}
