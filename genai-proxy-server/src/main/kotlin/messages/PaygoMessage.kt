package com.genflowly.messages

/** Customer classes and tiers: the admin Customers page. */
enum class PaygoMessage(override val english: String) : ServerMessage {
    PAYGO_CUSTOMER_NOT_FOUND("No customer has the id {customerId}"),
    PAYGO_CUSTOMER_ID_INVALID("customerId must be a customer id of at most {max} characters"),
    PAYGO_ACCOUNT_CLASS_INVALID("accountClass must be BYOK or PAYGO"),
    PAYGO_TIER_INVALID("tier must be FREE or PAID"),
    PAYGO_CHANGE_EMPTY("Send accountClass, tier or both"),
    PAYGO_LOOKUP_QUERY_INVALID("Search by an email, a username or a customer id of at most {max} characters"),
}
