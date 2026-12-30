package com.genflowly.config

/**
 * The index's queue and the table that says how far a customer's deletion is. Deletions always go to the queue; saves only
 * while the index [takesSaves].
 */
data class IndexConfig(val eventsQueueUrl: String, val progressTable: String, val takesSaves: Boolean = true) {
    companion object {
        /**
         * INDEX_EVENTS_QUEUE and INDEX_QUEUE_TABLE, by name, and INDEX_SAVES ("on" unless it says "off"). Null without the
         * first: the stage has no index, and nothing is sent. With it and without the rest the server doesn't start.
         */
        fun fromEnv(env: (String) -> String? = System::getenv): IndexConfig? {
            fun value(name: String) = env(name)?.trim()?.takeIf { it.isNotEmpty() }
            fun needed(name: String) = value(name) ?: error("INDEX_EVENTS_QUEUE is set and $name isn't")
            val queue = value("INDEX_EVENTS_QUEUE") ?: return null
            return IndexConfig(
                "https://sqs.${needed("AWS_REGION")}.amazonaws.com/${needed("AWS_ACCOUNT_ID")}/$queue", needed("INDEX_QUEUE_TABLE"),
                takesSaves = when (val saves = value("INDEX_SAVES") ?: "on") {
                    "on" -> true
                    "off" -> false
                    else -> error("INDEX_SAVES is \"on\" or \"off\", not \"$saves\"")
                },
            )
        }
    }
}
