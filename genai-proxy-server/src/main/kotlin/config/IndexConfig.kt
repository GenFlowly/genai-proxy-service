package com.genflowly.config

/** The index's queue and the table that says how far a customer's deletion is. */
data class IndexConfig(val eventsQueueUrl: String, val progressTable: String) {
    companion object {
        /** INDEX_EVENTS_QUEUE_URL and INDEX_QUEUE_TABLE. Null without the first: the stage has no index, and nothing is sent. */
        fun fromEnv(env: (String) -> String? = System::getenv): IndexConfig? {
            fun value(name: String) = env(name)?.trim()?.takeIf { it.isNotEmpty() }
            val url = value("INDEX_EVENTS_QUEUE_URL") ?: return null
            return IndexConfig(url, value("INDEX_QUEUE_TABLE") ?: error("INDEX_QUEUE_TABLE is not set: a customer's deletion would never be known to be done"))
        }
    }
}
