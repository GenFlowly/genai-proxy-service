package com.genflowly.messages

enum class AttachmentMessage(override val english: String) : ServerMessage {
    ATTACHMENT_INVALID("Invalid attachment"),
    ATTACHMENT_NOT_FOUND("Attachment not found"),
    ATTACHMENT_SIZE_TOO_SMALL("Attachment size must be at least 1 byte"),
    ATTACHMENT_UPLOAD_PDF_TOO_LARGE("PDF attachments must be at most {maxMb} MB"),
    ATTACHMENT_UPLOAD_TOO_LARGE("Attachments must be at most {maxMb} MB"),
}
