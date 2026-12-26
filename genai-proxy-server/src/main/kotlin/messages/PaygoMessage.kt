package com.genflowly.messages

/** Customer classes and tiers: the FREE caps, the platform's keys and the admin Customers page. */
enum class PaygoMessage(override val english: String) : ServerMessage {
    LIMIT_REACHED("You've reached the free plan's usage limit. It resets at {resetsAt}."),
    NO_PLATFORM_KEY("No AI provider is available for this request right now. Try again later."),
    PAYGO_LIMIT_INVALID("{name} must be a number from 0 to {max}"),
    PAYGO_CUSTOMER_NOT_FOUND("No customer has the id {customerId}"),
    PAYGO_CUSTOMER_ID_INVALID("customerId must be a customer id of at most {max} characters"),
    PAYGO_ACCOUNT_CLASS_INVALID("accountClass must be BYOK or PAYGO"),
    PAYGO_TIER_INVALID("tier must be FREE or PAID"),
    PAYGO_CHANGE_EMPTY("Send accountClass, tier or both"),
    PAYGO_LOOKUP_QUERY_INVALID("Search by an email, a username or a customer id of at most {max} characters"),
    PAYGO_DISABLED("PAYGO is off: every customer uses their own keys with no limits."),
    PAYGO_CAP_CHECK_UNAVAILABLE("Your free plan's usage can't be checked right now. Try again shortly."),
}
