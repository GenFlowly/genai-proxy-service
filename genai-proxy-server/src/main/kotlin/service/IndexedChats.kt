package com.genflowly.service

import com.genflowly.providers.RetrievalServerClient

/** "Delete indexed chats": takes every chat of a customer out of what a search finds by meaning. */
class IndexedChats(private val retrievalServerClient: RetrievalServerClient, private val index: IndexEvents) {
    /**
     * Removes every chat vector the customer has in their vector DB, and returns how many went. The index is asked first: it
     * does it even when the vector DB can't be reached here.
     */
    suspend fun delete(customerId: String): Int {
        index.request(index.deletedChatVectors(customerId))
        return retrievalServerClient.deleteCustomerVectors(customerId, dataType = CONVERSATION_DATA_TYPE)
    }

    private companion object {
        /** The engine's name for the chats' collections. */
        const val CONVERSATION_DATA_TYPE = "conversation"
    }
}
