package com.genflowly.config

/** The index's queue, the table that says how far a customer's deletion is and the function that says how a customer's items stand. */
data class IndexConfig(val eventsQueueUrl: String, val progressTable: String, val statusFunction: String?) {
    companion object {
        /**
         * INDEX_EVENTS_QUEUE, INDEX_QUEUE_TABLE and INDEX_STATUS_FUNCTION, by name. Null without a queue, as on a developer's
         * machine: nothing is sent. With a queue and without the table, the region or the account the server doesn't start;
         * without the function only the admin panel's index card has nothing to show.
         */
        fun fromEnv(env: (String) -> String? = System::getenv): IndexConfig? {
            fun value(name: String) = env(name)?.trim()?.takeIf { it.isNotEmpty() }
            fun needed(name: String) = value(name) ?: error("INDEX_EVENTS_QUEUE is set and $name isn't")
            val queue = value("INDEX_EVENTS_QUEUE") ?: return null
            return IndexConfig(
                "https://sqs.${needed("AWS_REGION")}.amazonaws.com/${needed("AWS_ACCOUNT_ID")}/$queue", needed("INDEX_QUEUE_TABLE"),
                value("INDEX_STATUS_FUNCTION"),
            )
        }
    }
}
