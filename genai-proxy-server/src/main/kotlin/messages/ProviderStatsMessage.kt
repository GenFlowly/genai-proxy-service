package com.genflowly.messages

/** An agent's per-provider claim stats. */
enum class ProviderStatsMessage(override val english: String) : ServerMessage {
    STATS_DATE_INVALID("Dates are YYYY-MM-DD (UTC); got '{value}'."),
    STATS_FROM_AFTER_TO("from is after to."),
}
