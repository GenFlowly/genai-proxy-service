package com.genflowly.messages

/** Messages any route can answer with: sign-in, access and malformed requests. */
enum class GeneralMessage(override val english: String) : ServerMessage {
    INTERNAL_ERROR("Internal server error"),
    INVALID_REQUEST("Invalid request"),
    INVALID_REQUEST_FORMAT("Invalid request format"),
    INVALID_REQUEST_BODY("Invalid request body"),
    MISSING_PARAMETER("Missing {name}"),
    ACCESS_DENIED("Access denied"),
    FORBIDDEN("Forbidden"),
    NOT_SIGNED_IN("Missing authentication token"),
    TOKEN_SUBJECT_MISMATCH("sub does not match token"),
    CUSTOMER_PROFILE_NOT_FOUND("Customer profile not found"),
    ADMIN_ACCESS_REQUIRED("Admin access required"),
    ADMIN_ACCOUNT_REQUIRED("Admin panel requires a @{domain} account"),
    AI_DATA_CONSENT_REQUIRED("Reload the app and agree to how your data is shared to continue."),
    REQUEST_TOO_LARGE("The request is too large."),
    ITEM_TOO_LARGE("This is too long to save. Make it shorter and try again."),
    RATE_LIMITED("Too many requests. Try again shortly."),
    SERVER_BUSY("The server is busy. Try again shortly."),
    REQUEST_TIMEOUT("The request arrived too slowly. Try again."),
}
