package com.genflowly.messages

/** Content reports, and who can be blocked. */
enum class ReportMessage(override val english: String) : ServerMessage {
    REPORT_NOT_ALLOWED("You can't report this item."),
    REPORT_NOT_FOUND("Report not found"),
    REPORT_ALREADY_RESOLVED("This report has already been resolved."),
    REPORT_DETAILS_TOO_LONG("Details can be at most {max} characters."),
    REPORT_INVALID_CURSOR("Invalid cursor"),
    REPORT_BLOCK_TARGET_NOT_FOUND("User not found"),
    REPORT_BLOCK_SELF("You can't block yourself."),
    REPORT_BLOCK_NOT_A_USER("That isn't a user."),
}
