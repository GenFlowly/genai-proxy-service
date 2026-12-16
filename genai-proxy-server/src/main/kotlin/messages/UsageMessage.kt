package com.genflowly.messages

/** Usage reports: the admin Customers page's usage view and export. */
enum class UsageMessage(override val english: String) : ServerMessage {
    USAGE_RANGE_INVALID("from and to must be dates (YYYY-MM-DD), from no later than to, at most {max} days apart"),
}
