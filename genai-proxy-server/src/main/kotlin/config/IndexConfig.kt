package com.genflowly.config

/**
 * The index's queue, the table that says how far a customer's deletion is and the function that says how a customer's items
 * stand. Deletions always go to the queue; saves only
 * while the index [takesSaves].
 */
data class IndexConfig(val eventsQueueUrl: String, val progressTable: String, val statusFunction: String, val takesSaves: Boolean = true) {
    companion object {
        /**
         * INDEX_EVENTS_QUEUE, INDEX_QUEUE_TABLE and INDEX_STATUS_FUNCTION, by name, and INDEX_SAVES ("on" unless it says "off"). Null until
         * INDEX_SET_UP is "done", which only a deploy that has proven the stage's index sets, and without a queue: the stage
         * has no index, and nothing is sent. With both and without the rest, or with another value, the server doesn't start.
         */
        fun fromEnv(env: (String) -> String? = System::getenv): IndexConfig? {
            fun value(name: String) = env(name)?.trim()?.takeIf { it.isNotEmpty() }
            fun needed(name: String) = value(name) ?: error("INDEX_EVENTS_QUEUE is set and $name isn't")
            when (val setUp = value("INDEX_SET_UP")) {
                null -> return null
                "done" -> Unit
                else -> error("INDEX_SET_UP is \"done\" or not set, not \"$setUp\"")
            }
            val queue = value("INDEX_EVENTS_QUEUE") ?: return null
            return IndexConfig(
                "https://sqs.${needed("AWS_REGION")}.amazonaws.com/${needed("AWS_ACCOUNT_ID")}/$queue", needed("INDEX_QUEUE_TABLE"),
                needed("INDEX_STATUS_FUNCTION"),
                takesSaves = when (val saves = value("INDEX_SAVES") ?: "on") {
                    "on" -> true
                    "off" -> false
                    else -> error("INDEX_SAVES is \"on\" or \"off\", not \"$saves\"")
                },
            )
        }
    }
}
