package com.genflowly.messages

/** The admin panel: request-agent map, system vendor keys, rate card and vendor allowlist. */
enum class AdminMessage(override val english: String) : ServerMessage {
    ADMIN_NO_MAPPING_TO_DISABLE("No mapping to disable"),
    ADMIN_REQUEST_TYPE_UNKNOWN("Unknown requestType: {requestType}. Valid: {validTypes}"),
    ADMIN_MAP_KEY_BLANK("mapKey must not be blank"),
    ADMIN_REQUEST_AGENT_MAPPING_NOT_FOUND("no mapping exists for {requestType}"),
    ADMIN_AI_VENDOR_UNKNOWN("Unknown AI vendor: {vendor}"),
    ADMIN_SYSTEM_API_KEY_NOT_FOUND("No system API key stored for vendor {vendor}"),
    ADMIN_MODEL_BLANK("Model must not be blank"),
    ADMIN_PRIORITY_TOO_LOW("Priority must be >= 1"),
    ADMIN_RATE_CARD_CATEGORY_UNKNOWN("Unknown category '{category}' — expected one of [{categories}]"),
    ADMIN_RATE_KEY_BLANK("rateKey must not be blank"),
    ADMIN_VENDOR_IDS_UNKNOWN("Unknown vendor id(s): {vendorIds}"),
}
