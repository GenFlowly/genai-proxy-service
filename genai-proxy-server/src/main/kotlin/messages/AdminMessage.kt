package com.genflowly.messages

/** The admin API: its guard, and the admin panel's request-agent map, system vendor keys, rate card and vendor allowlist. */
enum class AdminMessage(override val english: String) : ServerMessage {
    ADMIN_NO_MAPPING_TO_DISABLE("No mapping to disable"),
    ADMIN_REQUEST_TYPE_UNKNOWN("Unknown requestType: {requestType}. Valid: {validTypes}"),
    ADMIN_REQUEST_AGENT_MAPPING_NOT_FOUND("no mapping exists for {requestType}"),
    ADMIN_AI_VENDOR_UNKNOWN("Unknown AI vendor: {vendor}"),
    ADMIN_SYSTEM_API_KEY_NOT_FOUND("No system API key stored for vendor {vendor}"),
    ADMIN_MODEL_BLANK("Model must not be blank"),
    ADMIN_PRIORITY_TOO_LOW("Priority must be >= 1"),
    ADMIN_RATE_CARD_CATEGORY_UNKNOWN("Unknown category '{category}' — expected one of [{categories}]"),
    ADMIN_RATE_KEY_BLANK("rateKey must not be blank"),
    ADMIN_VENDOR_IDS_UNKNOWN("Unknown vendor id(s): {vendorIds}"),
    ADMIN_CLIENT_NOT_ALLOWED("Sign in through the admin panel to use the admin API"),
    ADMIN_ORIGIN_NOT_ALLOWED("Admin requests from this site are not allowed"),
    ADMIN_RATE_LIMITED("Too many admin requests. Try again in {seconds} seconds."),
    ADMIN_AUDIT_DATE_INVALID("{name} must be an ISO-8601 date or time, such as 2026-12-01 or 2026-12-01T09:30:00Z"),
    ADMIN_AUDIT_RANGE_INVALID("The start of the range must not be after its end"),
    ADMIN_PAGE_CURSOR_INVALID("This page link is not valid; start again from the first page"),
}
