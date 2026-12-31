package com.genflowly.service

/** "Delete indexed chats": takes every chat of a customer out of what a search finds by meaning. */
class IndexedChats(private val index: IndexEvents) {
    /** Returns once the index is sure to do it, however long the customer's vector DB is away. */
    suspend fun delete(customerId: String) = index.request(index.deletedChatVectors(customerId))
}
